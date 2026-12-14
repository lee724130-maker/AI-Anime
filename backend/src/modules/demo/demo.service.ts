import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { AIServiceUtil, AGNES_IMAGE_MODELS } from '../../utils/ai-service.util';
import { FileUrlService } from '../../common/security/file-url.service';
import { findFfmpeg } from '../../utils/ffmpeg.util';
import { downloadToFile } from '../../common/utils/safe-download.util';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';

const execFileAsync = promisify(execFile);

/**
 * 免登录体验页服务（2026-12-14）
 *
 * 目标：让匿名访客不注册就能体验「参考图一致性」，看到效果后再引导注册。
 * 设计原则（刻意与现有 generate 模块隔离）：
 *  - 不碰积分、不建 generation_tasks、不写 media_files —— 完全独立于付费链路；
 *  - 同步生成 + 前端轮询一个内存任务表（体验版够用，生产可换 Redis/DB）；
 *  - 结果烘焙水印到图片文件本身，分享出去自带品牌；
 *  - 按 IP 限流，默认每天 3 次。
 *
 * 生产化待办（本次不做）：任务表换 Redis 持久化（多实例）、限流换 Redis、
 * 增加图片验证码/HCaptcha 防脚本、清理 24h 前的临时文件定时任务。
 */
interface DemoJob {
  id: string;
  status: 'processing' | 'completed' | 'failed';
  progress: number;
  resultUrl?: string;
  thumbUrl?: string;
  error?: string;
  createdAt: number;
}

@Injectable()
export class DemoService {
  private readonly logger = new Logger(DemoService.name);
  private readonly jobs = new Map<string, DemoJob>();
  private readonly ipQuota = new Map<string, { day: string; count: number }>();
  private readonly DAILY_LIMIT = 3;
  private readonly JOB_TTL_MS = 2 * 3600 * 1000;

  constructor(
    private readonly aiService: AIServiceUtil,
    private readonly fileUrl: FileUrlService,
  ) {}

  /** 查询剩余次数（前端展示用） */
  quota(ip: string): { limit: number; remaining: number } {
    const used = this.currentUsage(ip);
    return { limit: this.DAILY_LIMIT, remaining: Math.max(0, this.DAILY_LIMIT - used) };
  }

  private currentUsage(ip: string): number {
    const day = new Date().toISOString().slice(0, 10);
    const rec = this.ipQuota.get(ip);
    if (!rec || rec.day !== day) return 0;
    return rec.count;
  }

  private consume(ip: string): void {
    const day = new Date().toISOString().slice(0, 10);
    const rec = this.ipQuota.get(ip);
    if (!rec || rec.day !== day) this.ipQuota.set(ip, { day, count: 1 });
    else rec.count += 1;
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [id, job] of this.jobs) if (now - job.createdAt > this.JOB_TTL_MS) this.jobs.delete(id);
  }

  /** 提交体验生成。images 为 Data URI Base64（前端压缩后），最多 3 张。 */
  async submit(ip: string, dto: { images: string[]; prompt: string; model?: string }): Promise<{ jobId: string }> {
    const images = Array.isArray(dto.images) ? dto.images : [];
    if (!images.length || images.length > 3) throw new BadRequestException('请上传 1–3 张参考图片');
    const prompt = String(dto.prompt || '').trim();
    if (!prompt) throw new BadRequestException('请输入图片描述');
    if (prompt.length > 800) throw new BadRequestException('描述请控制在 800 字以内');
    if (dto.model && !AGNES_IMAGE_MODELS.includes(dto.model as any)) {
      throw new BadRequestException('模型参数不合法');
    }
    if (this.currentUsage(ip) >= this.DAILY_LIMIT) {
      throw new BadRequestException(`今日免费体验次数已用完（每天 ${this.DAILY_LIMIT} 次），注册后可无限创作`);
    }
    this.consume(ip);
    this.cleanup();

    const jobId = `demo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const job: DemoJob = { id: jobId, status: 'processing', progress: 10, createdAt: Date.now() };
    this.jobs.set(jobId, job);

    // 异步执行，不阻塞请求；前端轮询 getJob
    void this.run(job, { images, prompt, model: dto.model });
    return { jobId };
  }

  getJob(jobId: string): DemoJob | null {
    this.cleanup();
    return this.jobs.get(jobId) || null;
  }

  private async run(job: DemoJob, dto: { images: string[]; prompt: string; model?: string }): Promise<void> {
    const outputDir = path.resolve(process.cwd(), 'output');
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
    try {
      job.progress = 30;
      // 体验版：参考图直接透传 Data URI（前端已压缩到 1024px 以内，总量可控）
      const totalBytes = dto.images.reduce((s, x) => s + x.length, 0);
      if (totalBytes > 8 * 1024 * 1024) throw new BadRequestException('参考图过大，请减少张数');

      job.progress = 50;
      const urls = await this.aiService.generateImage({
        prompt: dto.prompt,
        model: dto.model || undefined,
        numImages: 1,
        imageSize: '1K',
        ratio: '3:4',
        referenceImages: dto.images,
        // 体验版不加画风前缀，避免污染参考图一致性（与正式图生图一致）
      });

      job.progress = 80;
      if (!urls?.length) throw new Error('未生成图片');
      const remote = urls[0];
      const localPath = path.join(outputDir, `${job.id}_result.png`);
      await downloadToFile(remote, localPath, { maxBytes: 20 * 1024 * 1024, timeoutMs: 60000 });

      // 水印烘焙进图片文件本身：分享截图/转发均带品牌
      const watermarked = await this.bakeWatermark(localPath, outputDir, job.id);

      job.resultUrl = this.fileUrl.sign(`/static/${path.basename(watermarked)}`);
      job.progress = 100;
      job.status = 'completed';
      this.logger.log(`体验生成完成 ${job.id}`);
    } catch (err: any) {
      job.status = 'failed';
      job.error = err?.message || '生成失败，请稍后重试';
      this.logger.warn(`体验生成失败 ${job.id}: ${job.error}`);
    }
  }

  /** 用 ffmpeg drawtext 在右下角叠加半透明水印；失败则退回原图（不因水印挂掉体验） */
  private async bakeWatermark(src: string, outputDir: string, jobId: string): Promise<string> {
    const out = path.join(outputDir, `${jobId}_wm.png`);
    const text = 'AI Anime Free Trial';
    // 用英文避免中文字体缺失导致 tofu 方块；生产可换 detectFontFile + 中文文案
    try {
      const draw = `drawtext=text='${text}':fontcolor=white@0.75:fontsize=24:box=1:boxcolor=black@0.35:boxborderw=8:x=w-text_w-20:y=h-text_h-20`;
      await execFileAsync(findFfmpeg(), ['-y', '-v', 'quiet', '-i', src, '-vf', draw, out], { timeout: 60000 });
      if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
    } catch (err: any) {
      this.logger.warn(`水印叠加失败，使用原图: ${err?.message}`);
    }
    return src;
  }
}
