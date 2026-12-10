import { Injectable, BadRequestException, Logger, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository, InjectEntityManager } from '@nestjs/typeorm';
import { Repository, EntityManager, In } from 'typeorm';
import { AIServiceUtil, AGNES_IMAGE_MODELS, AGNES_IMAGE_RATIOS } from '../../utils/ai-service.util';
import { FFmpegUtil, findFfmpeg } from '../../utils/ffmpeg.util';
import { ensureImageThumb } from '../../utils/image-thumb.util';
import { ModelConfigService } from '../admin/model-config.service';
import { CreditsService } from '../credits/credits.service';
import { downloadToFile, resolveSafeStaticPath, assertSafeRemoteUrl } from '../../common/utils/safe-download.util';
import { friendlyMessage, toFriendlyError } from '../../common/utils/friendly-error';
import { MediaFile } from '../media/media-file.entity';
import { GenerationTask } from '../task/generation-task.entity';
import { User } from '../user/user.entity';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import axios from 'axios';
const execFileAsync = promisify(execFile);

/** 图片生图片参考图上限。Agnes 图片 API 硬上限 6 张（2026-12-10 生产实测：传 7 张报 400「输入图数量不能超过 6」）。
 *  超限时在扣费前拒绝（normalizeI2I 抛错），不静默截断——避免第 7 张被丢弃且 prompt 里残留 <Picture 7> 指向不存在的图。 */
const I2I_MAX_IMAGES = 6;

@Injectable()
export class GenerateService implements OnModuleDestroy {
  private readonly logger = new Logger(GenerateService.name);

  /** 后台生成任务并发上限（system_configs: max_concurrent_generations 可配置），超出部分排队等待 */
  private maxConcurrent = 3;
  private active = 0;
  private pending: Array<() => void> = [];
  /** 阶段3 3.2：与 pending 一一对应的 taskId，用于排队位次展示（不改造队列执行逻辑） */
  private pendingTaskIds: Array<number | undefined> = [];
  /** 阶段3 3.2：正在执行的 taskId，用于「你的任务已开始」判定 */
  private activeTaskIds = new Set<number>();

  /**
   * 执行体心跳：/generate 是进程内队列、任务不落 Bull，所以「进程没了」这件事在 DB 里
   * 根本看不出来——行会永远停在 processing（积分已预扣、既不完成也不退款）。
   * 执行期间每 20s 刷一次 heartbeat_at，给 TaskRecoveryService 当存活探针：
   * 心跳新鲜 = 真有执行体在跑；心跳停摆 = 孤儿，可安全判失败退款。
   *
   * value 里带 refs 计数，是因为「对仍在 processing 的任务点重试」是允许的
   * （retryGeneration 会对同一个 taskId 再 enqueue 一次）——一行可能挂着两个执行体。
   * 若只存单个定时器，后注册的覆盖前者、先结束的那个又把后者的定时器掐掉，
   * 还在跑的任务就失去探针、90s 后被误判成孤儿。计数归零才真正停表。
   */
  private readonly heartbeats = new Map<number, { timer: ReturnType<typeof setInterval>; refs: number }>();
  private static readonly HEARTBEAT_MS = 20_000;

  constructor(
    private readonly aiService: AIServiceUtil,
    private readonly ffmpeg: FFmpegUtil,
    private readonly modelConfigService: ModelConfigService,
    private readonly creditsService: CreditsService,
    @InjectRepository(MediaFile)
    private readonly mediaRepo: Repository<MediaFile>,
    @InjectRepository(GenerationTask)
    private readonly taskRepo: Repository<GenerationTask>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectEntityManager()
    private readonly entityManager: EntityManager,
  ) {
    this.creditsService.getConfigInt('max_concurrent_generations', 3).then((n) => {
      if (n >= 1 && n <= 20) this.maxConcurrent = n;
      this.logger.log(`[gen-queue] 并发上限 = ${this.maxConcurrent}`);
    }).catch(() => undefined);
  }

  /** 停机时清掉所有心跳定时器（任务终态由下次启动的自愈统一收口，不在此处写库） */
  onModuleDestroy() {
    for (const [, hb] of this.heartbeats) clearInterval(hb.timer);
    this.heartbeats.clear();
  }

  /** 起心跳，返回停止函数；taskId 为空（不经队列的调用）时不注册 */
  private startHeartbeat(taskId?: number): () => void {
    if (!taskId) return () => undefined;
    const existing = this.heartbeats.get(taskId);
    if (existing) {
      existing.refs += 1;
      return () => this.releaseHeartbeat(taskId);
    }
    const touch = () => {
      this.taskRepo.update(taskId, { heartbeat_at: new Date() }).catch(() => undefined);
    };
    touch();
    this.heartbeats.set(taskId, { timer: setInterval(touch, GenerateService.HEARTBEAT_MS), refs: 1 });
    return () => this.releaseHeartbeat(taskId);
  }

  /** 引用计数归零才真正停表（同一行的多个执行体共享一个心跳定时器） */
  private releaseHeartbeat(taskId: number) {
    const hb = this.heartbeats.get(taskId);
    if (!hb) return;
    hb.refs -= 1;
    if (hb.refs > 0) return;
    clearInterval(hb.timer);
    this.heartbeats.delete(taskId);
  }

  /** 任务入队：超过并发上限的排队等待，空闲时自动调度。taskId 用于执行期间刷心跳 */
  private enqueue<T>(fn: () => Promise<T>, taskId?: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // 入队即起心跳：任务一落库就是 processing，排队中的任务若没有心跳，
      // 会被 TaskRecoveryService 误判成孤儿并退款掉（并发上限 3 时排队几分钟是常态）。
      const stopHeartbeat = this.startHeartbeat(taskId);
      const job = () => {
        this.active++;
        if (taskId) this.activeTaskIds.add(taskId);
        this.logger.log(`[gen-queue] 开始执行 active=${this.active} pending=${this.pending.length}`);
        fn().then(resolve, reject).finally(() => {
          stopHeartbeat();
          this.active--;
          if (taskId) this.activeTaskIds.delete(taskId);
          this.drain();
        });
      };
      this.pending.push(job);
      this.pendingTaskIds.push(taskId);
      this.drain();
    });
  }

  private drain() {
    while (this.active < this.maxConcurrent && this.pending.length > 0) {
      const job = this.pending.shift()!;
      this.pendingTaskIds.shift();
      job();
    }
  }

  /**
   * 阶段3 3.2：队列状态（供前端把「排队等待中」变成可感知的位次与预计时长）。
   * 只读，不影响调度。estimateMinutes 用保守值 4 分钟/任务（Agnes 单账号约 4~5 分钟/张）。
   */
  getQueueStatus() {
    const MINUTES_PER_TASK = 4;
    return {
      active: this.active,
      pending: this.pending.length,
      maxConcurrent: this.maxConcurrent,
      estimateMinutesPerTask: MINUTES_PER_TASK,
      // 前面还有多少任务 = 正在执行占满的余量 + 排在自己前面的数量（粗估）
      roughlyWaitMinutes: this.pending.length * MINUTES_PER_TASK,
    };
  }

  /** 某任务当前的排队位次（0 = 不在排队，可能在运行中或已结束） */
  getTaskQueuePosition(taskId: number): number {
    const idx = this.pendingTaskIds.indexOf(taskId);
    return idx < 0 ? 0 : idx + 1;
  }

  /** 某任务是否正在执行（阶段3 3.2：排队卡片据此显示「已开始」） */
  isTaskRunning(taskId: number): boolean {
    return this.activeTaskIds.has(taskId);
  }

  /**
   * 生成配音字幕（SRT）：按标点切句，按字符占比把 TTS 音频时长分给各句（与 video.processor 同款逻辑）。
   * 任何失败返回 undefined——字幕是增强项，绝不能拖垮配音主链。
   */
  private async buildVoiceSubtitles(ttsText: string, audioPath: string, taskId: number): Promise<string | undefined> {
    try {
      const duration = audioPath ? await this.ffmpeg.getAudioDuration(audioPath) : 5;
      const sentences = ttsText
        .split(/[。！？；.!?;]/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (sentences.length === 0) sentences.push(ttsText);
      const totalChars = sentences.reduce((sum, s) => sum + s.length, 0);
      let currentTime = 0;
      const segments = sentences.map((text) => {
        const charRatio = totalChars > 0 ? text.length / totalChars : 1 / sentences.length;
        const segDuration = Math.max(duration * charRatio, 1.5);
        const start = currentTime;
        currentTime += segDuration;
        const end = Math.min(currentTime, duration);
        return { start, end, text };
      });
      if (segments.length > 0) segments[segments.length - 1].end = duration;
      const subPath = this.ffmpeg.createSubtitleFile(segments);
      this.logger.log(`任务 ${taskId} 字幕已生成：${segments.length} 句 / 音频 ${duration.toFixed(1)}s`);
      return subPath;
    } catch (subErr: any) {
      this.logger.warn(`任务 ${taskId} 字幕生成失败，跳过字幕烧录: ${subErr.message}`);
      return undefined;
    }
  }

  /** 更新任务进度（单调递增 + 内存对象与 DB 同步，避免 save 覆盖旧值） */
  private async updateProgress(task: any, progress: number) {
    if (progress <= (task.progress || 0)) return;
    task.progress = progress;
    await this.taskRepo.update(task.id, { progress });
  }

  /**
   * 终态写入（completed/failed）：必须用 UPDATE 而非 save()。
   * TypeORM save() 对「执行期间被用户删除的行」会 upsert 复活（2026-10-23 冒烟实测：
   * 删掉 processing 任务后，480s 完成时 save 把行写回 completed，任务在历史里复活）。
   * UPDATE 对不存在的行 affected=0、绝不重建；affected=0 时顺手清掉执行期间新建的
   * 悬挂 media_files 行（其文件不再被引用，走 30 天孤儿清理）。
   *
   * 2026-10-29 追加 WHERE status 条件：进程重启遗留的孤儿任务已由 TaskRecoveryService
   * 判失败并退款，若那个「其实还活着」的慢执行体后来才完成，不能把行覆盖回 completed
   * ——否则用户既拿到退款又拿到成片（双花）。affected=0 时同样按悬挂文件清理。
   */
  private async finalizeTask(task: GenerationTask): Promise<boolean> {
    const res = await this.taskRepo.update(
      { id: task.id, status: In(['processing', 'pending']) },
      {
        status: task.status,
        output_data: task.output_data,
        error_msg: task.error_msg ?? null,
        error_code: task.error_code ?? null,
        credits_charged: task.credits_charged,
        completed_at: task.completed_at ?? null,
      },
    );
    if (!res.affected) {
      await this.mediaRepo.delete({ task_id: task.id });
      this.logger.log(`任务 ${task.id} 终态写入被跳过（行已被用户删除，或已被孤儿回收结清），不覆盖既有终态并清理悬挂 media_files`);
      return false;
    }
    return true;
  }

  /** Agnes 图像档位阶梯倍数（2026-10-21 拍板：1K=基础 / 2K=2倍 / 3K=4倍 / 4K=8倍） */
  private readonly imageTierMultipliers: Record<string, number> = { '1K': 1, '2K': 2, '3K': 4, '4K': 8 };

  /** 图：5 分/张 × 档位倍数；视频：480p=10/720p=20/1080p=40 × ceil(时长/5) */
  private async estimateCreditCost(dto: any): Promise<number> {
    if (dto.type === 'image') {
      const per = await this.creditsService.getConfigInt('credit_cost_image', 5);
      const tierMult = this.imageTierMultipliers[String(dto.image_size || '1K').toUpperCase()] ?? 1;
      return per * tierMult * (dto.num_images || 1);
    }
    const res = dto.resolution || '720p';
    const defaults: Record<string, number> = { '480p': 10, '720p': 20, '1080p': 40 };
    const base = await this.creditsService.getConfigInt(`credit_cost_${res}`, defaults[res] ?? 20);
    const mult = Math.max(1, Math.ceil(Number(dto.duration || 5) / 5));
    return base * mult;
  }

  /** 积分扣费规则（供前端展示，读 system_configs 实时值） */
  async getCreditRules(): Promise<Record<string, any>> {
    const [image, r480, r720, r1080] = await Promise.all([
      this.creditsService.getConfigInt('credit_cost_image', 5),
      this.creditsService.getConfigInt('credit_cost_480p', 10),
      this.creditsService.getConfigInt('credit_cost_720p', 20),
      this.creditsService.getConfigInt('credit_cost_1080p', 40),
    ]);
    return {
      image_per_image: image,
      image_size_multipliers: { ...this.imageTierMultipliers },
      video_480p_per_5s: r480,
      video_720p_per_5s: r720,
      video_1080p_per_5s: r1080,
      video_unit_seconds: 5,
      refund_on_failure: true,
    };
  }

  // ─── 图片生图片（2026-11-05 按 docs/图片生图片-实施方案 实现）───────────────

  /** 参考图统一转 Data URI Base64。
   *  Agnes 图生图只接受公网 HTTPS URL 或 Data URI；项目上传/资产库返回的是本地 /static/*。
   *  /static/* → resolveSafeStaticPath 安全解析；http(s) → 防 SSRF 校验后下载临时文件。
   *  统一用 ffmpeg 压到 1024px 宽 / ~100KB JPEG，避免 base64 请求体过大。 */
  private async prepareReferenceImages(urls: string[], taskId: number): Promise<string[]> {
    const outputDir = path.resolve(process.cwd(), 'output');
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
    // 复用 FFmpegUtil 的多级探测（FFMPEG_PATH → tools 目录 → @ffmpeg-installer → PATH）。
    // 旧逻辑只读 env + tools/ffmpeg/ffmpeg.exe；本机 env 那行被注释吞掉、tools 目录不存在 → ENOENT。
    const ffmpegBin = findFfmpeg();
    const out: string[] = [];
    const temps: string[] = [];
    try {
      for (let i = 0; i < urls.length; i++) {
        const raw = String(urls[i] || '').trim();
        let src: string | null = null;
        if (!/^https?:\/\//i.test(raw)) {
          src = resolveSafeStaticPath(raw);
          if (!src || !fs.existsSync(src)) {
            throw new BadRequestException(`第 ${i + 1} 张参考图无法读取（路径不合法或文件不存在）`);
          }
        } else {
          // 二期公网 URL 输入的后端通路：一期仅用于资产库里存外链的情况
          await assertSafeRemoteUrl(raw);
          const tmp = path.join(outputDir, `i2i_src_${taskId}_${i}_${Date.now()}.img`);
          await downloadToFile(raw, tmp, { maxBytes: 20 * 1024 * 1024, timeoutMs: 30000 });
          src = tmp;
          temps.push(tmp);
        }
        const jpg = path.join(outputDir, `i2i_ref_${taskId}_${i}_${Date.now()}.jpg`);
        temps.push(jpg);
        await execFileAsync(ffmpegBin,
          ['-y', '-v', 'quiet', '-i', src, '-vf', 'scale=1024:-2', '-q:v', '5', '-frames:v', '1', jpg],
          { timeout: 60000 });
        if (!fs.existsSync(jpg) || fs.statSync(jpg).size === 0) {
          throw new Error(`第 ${i + 1} 张参考图压缩失败`);
        }
        out.push(`data:image/jpeg;base64,${fs.readFileSync(jpg).toString('base64')}`);
      }
      const total = out.reduce((s, x) => s + x.length, 0);
      if (total > 12 * 1024 * 1024) {
        throw new BadRequestException('参考图总大小超出限制，请减少张数或使用更小的图片');
      }
      return out;
    } finally {
      for (const f of temps) {
        try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* ignore */ }
      }
    }
  }

  async imageToImage(userId: number, dto: {
    images: string[];
    prompt: string;
    model?: string;
    image_size?: string;
    ratio?: string;
  }) {
    const normalized = this.normalizeI2I(dto);
    const taskId = await this.launchI2ITask(userId, normalized, 'image_to_image');
    return { taskId, status: 'processing' };
  }

  /**
   * 漫画工作室逐格生成入口（2026-11-06）。
   * 与「图片生图片」共用校验、计费、建任务、队列、落盘与失败退款，只改 source 与元数据，
   * 不复制一份生图逻辑。见 docs/漫画工作室-生图流程编排-2026-11-06.md §8。
   */
  async createComicPanelTask(userId: number, dto: {
    images: string[];
    prompt: string;
    model?: string;
    image_size?: string;
    ratio?: string;
  }, meta: { comicProjectId: number; group: string; pageNo: number }): Promise<number> {
    const normalized = this.normalizeI2I(dto);
    return this.launchI2ITask(userId, normalized, 'comic_panel', meta);
  }

  /** 单张图生图积分报价（供漫画工作室审格门控预估） */
  async quoteImageCost(imageSize?: string): Promise<number> {
    return this.estimateCreditCost({ type: 'image', num_images: 1, image_size: imageSize || '1K' });
  }

  /**
   * V2 角色设定本的图像块生成入口：复用与剧情页同一套计费/任务/队列/落盘/退款。
   * 不传 images → 纯文生图；传入 images → 按图生图（i2i），逻辑由 normalizeI2I 统一处理。
   */
  async createSheetBlockTask(userId: number, dto: {
    prompt: string;
    images?: string[];
    model?: string;
    image_size?: string;
    ratio?: string;
  }, meta: { comicProjectId: number; characterId: string; block: string }): Promise<number> {
    const normalized = this.normalizeI2I({ ...dto, images: Array.isArray(dto.images) ? dto.images : [] }, false);
    return this.launchI2ITask(userId, normalized, 'comic_sheet', meta);
  }

  private normalizeI2I(dto: any, requireImages = true) {
    const { images, prompt, model } = dto;
    if (!prompt?.trim()) throw new BadRequestException('请输入图片描述');
    if (requireImages && (!Array.isArray(images) || images.length === 0)) throw new BadRequestException('请提供至少一张参考图片');
    if (images.length > I2I_MAX_IMAGES) throw new BadRequestException(`最多支持 ${I2I_MAX_IMAGES} 张参考图片`);
    if (model && !AGNES_IMAGE_MODELS.includes(model as any)) {
      throw new BadRequestException('仅支持 Agnes Image 2.1 / 2.5 Flash');
    }
    const imageSize = dto.image_size ? String(dto.image_size).toUpperCase() : '1K';
    if (!['1K', '2K', '3K', '4K'].includes(imageSize)) {
      throw new BadRequestException('图像强度仅支持 1K / 2K / 3K / 4K');
    }
    const ratio = dto.ratio || '3:4';
    if (!AGNES_IMAGE_RATIOS.includes(ratio as any)) {
      throw new BadRequestException(`比例仅支持 ${AGNES_IMAGE_RATIOS.join(' / ')}`);
    }
    return { ...dto, image_size: imageSize, ratio };
  }

  private async launchI2ITask(
    userId: number,
    normalized: any,
    source: string,
    meta?: { comicProjectId: number; group?: string; pageNo?: number; characterId?: string; block?: string },
  ): Promise<number> {
    const model = normalized.model;
    // 2026-12-04 延迟计费（仅角色设定本 comic_sheet）：
    // 设定本是「反复试错」的环节，用户会对同一块重生成很多次、再把不满意的删掉。
    // 若每次生成都实时扣费，试错成本不可控。因此这里**不扣积分**，把 credit_cost 记 0，
    // 由 ComicStudioService.settleSheetCredits() 在用户进入「分格脚本」时按**最终保留的张数**一次性结算。
    // 注意：credit_cost=0 同时保证了 runImageToImage 失败分支不会去退一笔从未扣过的款。
    const deferredBilling = source === 'comic_sheet';
    const creditCost = deferredBilling
      ? 0
      : await this.estimateCreditCost({ type: 'image', num_images: 1, image_size: normalized.image_size });
    if (!deferredBilling) {
      const charged = await this.creditsService.charge(userId, creditCost);
      if (!charged) {
        throw new BadRequestException(`积分不足，本次生成需要 ${creditCost} 积分，请稍后再试`);
      }
    }

    const task = await this.taskRepo.save({
      user_id: userId,
      type: 'image',
      source,
      status: 'processing',
      model_name: model || AGNES_IMAGE_MODELS[0],
      credit_cost: creditCost,
      input_data: JSON.stringify(meta ? { ...normalized, ...meta } : normalized),
    });

    void this.enqueue(() => this.runImageToImage(userId, task.id, normalized), task.id).catch((err: any) => {
      this.logger.error(`[后台] 图生图任务 ${task.id} (${source}) 异常: ${err.message}`);
    });
    return task.id;
  }

  private async runImageToImage(userId: number, taskId: number, dto: {
    images: string[];
    prompt: string;
    model?: string;
    image_size?: string;
    ratio?: string;
  }) {
    const task = await this.taskRepo.findOne({ where: { id: taskId } });
    if (!task) return;
    try {
      await this.updateProgress(task, 10);
      const refs = await this.prepareReferenceImages(dto.images, taskId);
      await this.updateProgress(task, 30);

      const urls = await this.aiService.generateImage({
        prompt: dto.prompt,
        model: dto.model || undefined,
        numImages: 1,
        imageSize: dto.image_size || '1K',
        ratio: dto.ratio || '3:4',
        referenceImages: refs,
        style: undefined, // 关键：不让画风前缀污染参考图，见方案 §2.2
      });
      await this.updateProgress(task, 70);

      const results: any[] = [];
      for (const url of urls) {
        const localUrl = await this.downloadToLocal(url, `i2i_${task.id}`);
        const file = await this.mediaRepo.save({
          user_id: userId,
          task_id: task.id,
          type: 'image',
          url: localUrl,
          original_name: path.basename(localUrl),
          mime_type: 'image/png',
        });
        // 缩略图失败不影响任务完成：前端拿到 thumb_url 才用，否则仍用原图。
        const thumbUrl = await ensureImageThumb(localUrl);
        results.push({ id: file.id, url: localUrl, ...(thumbUrl ? { thumb_url: thumbUrl } : {}), view: '结果' });
      }

      task.status = 'completed';
      task.output_data = JSON.stringify(results);
      task.credits_charged = true;
      task.completed_at = new Date();
      await this.updateProgress(task, 100);
      await this.finalizeTask(task);
      this.logger.log(`任务 ${task.id} 图片生图片完成`);
    } catch (err: any) {
      task.status = 'failed';
      task.error_msg = friendlyMessage(err);
      task.error_code = toFriendlyError(err).code;
      task.completed_at = new Date();
      if (task.credit_cost > 0 && !task.credits_charged) {
        await this.creditsService.refund(task.user_id, task.credit_cost, `gen_i2i_${task.id}`);
        task.credits_charged = true;
      }
      await this.finalizeTask(task);
      // 设定本块 credit_cost=0（延迟计费），失败时无需退款；其余来源照旧退已扣的钱。
      this.logger.warn(`任务 ${task.id} 图片生图片失败，${task.credit_cost > 0 ? '已退款' : '无需退款（延迟计费/零费用）'}: ${err.message}`);
    }
  }

  async textToImage(userId: number, dto: {
    prompt: string;
    style?: string;
    num_images?: number;
    model?: string;
    width?: number;
    height?: number;
    image_size?: string;
  }) {
    const { prompt, model } = dto;
    if (!prompt) throw new BadRequestException('请输入描述');

    // Agnes 图像档位白名单（2026-10-21 拍板：1K/2K/3K/4K，缺省 1K）
    if (dto.image_size !== undefined) {
      const allowed = ['1K', '2K', '3K', '4K'];
      dto.image_size = String(dto.image_size).toUpperCase();
      if (!allowed.includes(dto.image_size)) {
        throw new BadRequestException(`图像强度仅支持 ${allowed.join(' / ')}`);
      }
    }

    // 2026-11-05：全站生图只允许 Agnes Image 2.1 / 2.5 Flash
    if (model && !AGNES_IMAGE_MODELS.includes(model as any)) {
      throw new BadRequestException('仅支持 Agnes Image 2.1 / 2.5 Flash');
    }
    // 未指定时记录实际使用的默认模型，避免历史任务里 model_name 为空
    const modelName = model || AGNES_IMAGE_MODELS[0];

    const creditCost = await this.estimateCreditCost({ type: 'image', num_images: dto.num_images, image_size: dto.image_size });
    const charged = await this.creditsService.charge(userId, creditCost);
    if (!charged) {
      throw new BadRequestException(`积分不足，本次生成需要 ${creditCost} 积分，请稍后再试`);
    }

    const task = await this.taskRepo.save({
      user_id: userId,
      type: 'image',
      status: 'processing',
      model_name: modelName,
      credit_cost: creditCost,
      input_data: JSON.stringify(dto),
    });

    void this.enqueue(() => this.runTextToImage(userId, task.id, dto), task.id).catch((err: any) => {
      this.logger.error(`[后台] 文生图任务 ${task.id} 异常: ${err.message}`);
    });

    return { taskId: task.id, status: 'processing' };
  }

  private async runTextToImage(userId: number, taskId: number, dto: {
    prompt: string;
    style?: string;
    num_images?: number;
    model?: string;
    width?: number;
    height?: number;
    image_size?: string;
  }) {
    const task = await this.taskRepo.findOne({ where: { id: taskId } });
    if (!task) return;
    const { prompt, style, num_images } = dto;
    let expandedPrompt = prompt;
    await this.updateProgress(task, 10);

    if (prompt.length < 15) {
      await this.updateProgress(task, 15);
      try {
        const systemPrompt = `你是一个AI绘图Prompt扩写专家，对各类动漫、游戏、小说角色了如指掌。

用户会输入简短的关键词（如角色名、作品名等），你需要：

1. 调用你的知识库，补全角色的完整视觉特征：
   - 外貌：发色、发型、瞳色、肤色、脸型、体型
   - 服装：上衣、下装、外套、鞋子、饰品、武器/道具
   - 气质：冷酷、温柔、英气、可爱等

2. 补充场景和构图：
   - 背景环境、光影氛围
   - 视角（全身/半身/特写）、构图
   - 画风（日系动画风、厚涂、赛璐璐、写实等）

3. 输出一段50-150字的纯描述文本，直接用作文生图模型的提示词

4. 规则：
   - 如果确定角色设定，按准确设定描述
   - 如果不确定某些细节，用合理且美观的创作填补，不要写"不确定"
   - 直接输出描述，不要任何解释、前缀、引号`;
        const expanded = await this.aiService.chatCompletion([
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `请扩写以下关键词，生成详细的视觉描述：${prompt}` },
        ], { temperature: 0.7, maxTokens: 500 });
        if (expanded && expanded.length > prompt.length) {
          expandedPrompt = expanded;
          this.logger.log(`Prompt auto-expanded: "${prompt}" → "${expanded.slice(0, 100)}..."`);
        }
      } catch (err: any) {
        this.logger.warn(`Prompt expansion failed, using original: ${err.message}`);
      }
    }

    const viewConfigs: Array<{ label: string; promptSuffix: string }> = [];
    const count = num_images || 1;
    if (count === 1) {
      viewConfigs.push({ label: '正面', promptSuffix: '' });
    } else if (count === 2) {
      viewConfigs.push({ label: '正面', promptSuffix: ', front view, character facing camera, full body' });
      viewConfigs.push({ label: '背面', promptSuffix: ', back view, character facing away, showing full back' });
    } else if (count === 4) {
      viewConfigs.push({ label: '正面', promptSuffix: ', front view, character facing camera, full body' });
      viewConfigs.push({ label: '背面', promptSuffix: ', back view, character facing away, showing full back' });
      viewConfigs.push({ label: '左侧', promptSuffix: ', left side view, character facing left, full body profile' });
      viewConfigs.push({ label: '右侧', promptSuffix: ', right side view, character facing right, full body profile' });
    } else {
      const genericViews = ['正面', '背面', '左侧', '右侧', '俯视', '仰视'];
      for (let i = 0; i < count; i++) {
        viewConfigs.push({ label: genericViews[i % genericViews.length], promptSuffix: '' });
      }
    }

    try {
      const results: any[] = [];
      const total = viewConfigs.length;
      for (let vi = 0; vi < total; vi++) {
        const view = viewConfigs[vi];
        const viewPrompt = expandedPrompt + view.promptSuffix;
        await this.updateProgress(task, 20 + Math.round((vi / total) * 60));
        const urls = await this.aiService.generateImage({
          prompt: viewPrompt,
          style: style || 'realistic',
          numImages: 1,
          width: dto.width || 1080,
          height: dto.height || 1920,
          model: dto.model || undefined,
          imageSize: dto.image_size || undefined,
        });
        for (const url of urls) {
          const localUrl = await this.downloadToLocal(url, `img_${task.id}_${view.label}`);
          const file = await this.mediaRepo.save({
            user_id: userId,
            task_id: task.id,
            type: 'image',
            url: localUrl,
            original_name: path.basename(localUrl),
            mime_type: 'image/png',
          });
          const thumbUrl = await ensureImageThumb(localUrl);
          results.push({ id: file.id, url: localUrl, ...(thumbUrl ? { thumb_url: thumbUrl } : {}), view: view.label });
        }
        await this.updateProgress(task, 20 + Math.round(((vi + 1) / total) * 60));
      }

      task.status = 'completed';
      task.output_data = JSON.stringify(results);
      task.credits_charged = true;
      task.completed_at = new Date();
      await this.updateProgress(task, 100);
      await this.finalizeTask(task);
      this.logger.log(`任务 ${task.id} 文生图完成`);
    } catch (err: any) {
      task.status = 'failed';
      task.error_msg = friendlyMessage(err);
      task.error_code = toFriendlyError(err).code;
      task.completed_at = new Date();
      if (task.credit_cost > 0 && !task.credits_charged) {
        await this.creditsService.refund(task.user_id, task.credit_cost, `gen_t2i_${task.id}`);
        task.credits_charged = true;
      }
      await this.finalizeTask(task);
      this.logger.warn(`任务 ${task.id} 文生图失败，已${task.credit_cost > 0 ? '退款' : '处理'}: ${err.message}`);
    }
  }

  async textToVideo(userId: number, dto: {
    prompt: string;
    style?: string;
    resolution?: string;
    ratio?: string;
    duration?: number;
    model?: string;
    voiceover?: boolean;
    voiceover_text?: string;
    tts_voice?: string;
    cover_prompt?: string;
  }) {
    const { prompt, model } = dto;
    if (!prompt) throw new BadRequestException('请输入描述');

    let modelName = '';
    if (model) {
      const models = await this.modelConfigService.findActive('video', 't2v');
      const match = models.find((m: any) => m.model_id === model);
      if (!match) throw new BadRequestException(`模型 ${model} 不存在或未启用`);
      modelName = match.model_name;
    }

    const creditCost = await this.estimateCreditCost({ type: 'video', resolution: dto.resolution, duration: dto.duration });
    const charged = await this.creditsService.charge(userId, creditCost);
    if (!charged) {
      throw new BadRequestException(`积分不足，本次生成需要 ${creditCost} 积分，请稍后再试`);
    }

    const task = await this.taskRepo.save({
      user_id: userId,
      type: 'video',
      status: 'processing',
      model_name: modelName,
      credit_cost: creditCost,
      input_data: JSON.stringify(dto),
    });

    void this.enqueue(() => this.runTextToVideo(userId, task.id, dto), task.id).catch((err: any) => {
      this.logger.error(`[后台] 文生视频任务 ${task.id} 异常: ${err.message}`);
    });

    return { taskId: task.id, status: 'processing' };
  }

  private async runTextToVideo(userId: number, taskId: number, dto: {
    prompt: string;
    style?: string;
    resolution?: string;
    ratio?: string;
    duration?: number;
    model?: string;
    voiceover?: boolean;
    voiceover_text?: string;
    tts_voice?: string;
    cover_prompt?: string;
  }) {
    const task = await this.taskRepo.findOne({ where: { id: taskId } });
    if (!task) return;
    const { prompt, style, resolution, ratio, duration, model } = dto;
    await this.updateProgress(task, 10);

    try {
      await this.updateProgress(task, 20);
      const videoUrl = await this.aiService.generateVideo({
        imageUrl: '',
        prompt,
        duration: duration || 5,
        resolution: resolution || '720p',
        ratio: ratio || '9:16',
        model: model || '',
        videoType: 't2v',
        style,
      }, prompt, (p) => {
        void this.updateProgress(task, Math.min(85, Math.max(30, p))).catch((e: any) =>
          this.logger.warn(`进度更新失败(忽略) task=${task.id}: ${e.message}`));
      });

      let localUrl = await this.downloadToLocal(videoUrl, `vid_${task.id}`);
      await this.updateProgress(task, 92);

      // Voiceover: TTS narration merged into the generated video
      if (dto.voiceover) {
        try {
          const ttsText = (dto.voiceover_text || prompt || '').slice(0, 500);
          if (ttsText) {
            const voice = dto.tts_voice || (/[\u4e00-\u9fa5]/.test(ttsText) ? 'xingyu' : 'alloy');
            const audioBuf = await this.aiService.generateTTS({ text: ttsText, voice, speed: 1.0 });
            if (audioBuf && audioBuf.byteLength > 0) {
              const outputDir = path.resolve(process.cwd(), 'output');
              const ttsPath = path.join(outputDir, `tts_${task.id}_${Date.now()}.mp3`);
              fs.writeFileSync(ttsPath, Buffer.from(audioBuf));
              const localAbs = localUrl.startsWith('/static/')
                ? path.join(outputDir, path.basename(localUrl))
                : localUrl;
              const subPath = await this.buildVoiceSubtitles(ttsText, ttsPath, task.id);
              const voicedPath = await this.ffmpeg.compositeVideoWithAudio(
                localAbs, ttsPath, duration || 5,
                path.join(outputDir, `vid_${task.id}_voiced_${Date.now()}.mp4`),
                subPath,
              );
              if (voicedPath && fs.existsSync(voicedPath)) {
                localUrl = `/static/${path.basename(voicedPath)}`;
                this.logger.log(`任务 ${task.id} 文生视频配音完成${subPath ? ' + 字幕烧录' : ''}`);
              }
            }
          }
        } catch (voErr: any) {
          this.logger.warn(`任务 ${task.id} 配音失败，保留无声版本: ${voErr.message}`);
        }
      }

      const file = await this.mediaRepo.save({
        user_id: userId,
        task_id: task.id,
        type: 'video',
        url: localUrl,
        original_name: path.basename(localUrl),
        mime_type: 'video/mp4',
      });

      task.status = 'completed';
      task.output_data = JSON.stringify({ id: file.id, url: localUrl });
      task.credits_charged = true;
      task.completed_at = new Date();
      await this.updateProgress(task, 100);
      await this.finalizeTask(task);
      this.logger.log(`任务 ${task.id} 文生视频完成`);
      // C：异步自动生成封面（不阻塞任务收尾，失败静默降级）
      void this.generateAutoCover(task.id, {
        coverPrompt: dto.cover_prompt,
        videoPrompt: prompt,
        style,
        ratio: ratio || '9:16',
      });
    } catch (err: any) {
      task.status = 'failed';
      task.error_msg = friendlyMessage(err);
      task.error_code = toFriendlyError(err).code;
      task.completed_at = new Date();
      if (task.credit_cost > 0 && !task.credits_charged) {
        await this.creditsService.refund(task.user_id, task.credit_cost, `gen_t2v_${task.id}`);
        task.credits_charged = true;
      }
      await this.finalizeTask(task);
      this.logger.warn(`任务 ${task.id} 文生视频失败，已${task.credit_cost > 0 ? '退款' : '处理'}: ${err.message}`);
    }
  }

  async imageToVideo(userId: number, dto: {
    image_url: string;
    media?: Array<{ type: string; url: string }>;
    prompt?: string;
    style?: string;
    resolution?: string;
    ratio?: string;
    duration?: number;
    model?: string;
    voiceover?: boolean;
    voiceover_text?: string;
    tts_voice?: string;
    cover_prompt?: string;
  }) {
    const { image_url, media, model } = dto;
    if (!image_url && (!media || media.length === 0)) throw new BadRequestException('请提供参考图片');

    let modelName = '';
    if (model) {
      const models = await this.modelConfigService.findActive('video', 'i2v');
      const match = models.find((m: any) => m.model_id === model);
      if (!match) throw new BadRequestException(`模型 ${model} 不存在或未启用`);
      modelName = match.model_name;
    }

    const creditCost = await this.estimateCreditCost({ type: 'video', resolution: dto.resolution, duration: dto.duration });
    const charged = await this.creditsService.charge(userId, creditCost);
    if (!charged) {
      throw new BadRequestException(`积分不足，本次生成需要 ${creditCost} 积分，请稍后再试`);
    }

    const task = await this.taskRepo.save({
      user_id: userId,
      type: 'video',
      source: 'image_to_video',
      status: 'processing',
      model_name: modelName,
      credit_cost: creditCost,
      input_data: JSON.stringify(dto),
    });

    void this.enqueue(() => this.runImageToVideo(userId, task.id, dto), task.id).catch((err: any) => {
      this.logger.error(`[后台] 图生视频任务 ${task.id} 异常: ${err.message}`);
    });

    return { taskId: task.id, status: 'processing' };
  }

  private async runImageToVideo(userId: number, taskId: number, dto: {
    image_url: string;
    media?: Array<{ type: string; url: string }>;
    prompt?: string;
    style?: string;
    resolution?: string;
    ratio?: string;
    duration?: number;
    model?: string;
    voiceover?: boolean;
    voiceover_text?: string;
    tts_voice?: string;
    cover_prompt?: string;
  }) {
    const task = await this.taskRepo.findOne({ where: { id: taskId } });
    if (!task) return;
    const { image_url, media, prompt, style, resolution, ratio, duration, model } = dto;
    await this.updateProgress(task, 10);

    try {
      // 自动判断使用 I2V 还是 R2V
      const videoType = media && media.length > 1 ? 'r2v' : 'i2v';
      await this.updateProgress(task, 20);
      const videoUrl = await this.aiService.generateVideo({
        imageUrl: image_url,
        media: media,
        prompt: prompt || '',
        duration: duration || 5,
        resolution: resolution || '720p',
        ratio: ratio || '9:16',
        model: model || '',
        videoType,
        style,
      }, prompt, (p) => {
        void this.updateProgress(task, Math.min(85, Math.max(30, p))).catch((e: any) =>
          this.logger.warn(`进度更新失败(忽略) task=${task.id}: ${e.message}`));
      });

      let localUrl = await this.downloadToLocal(videoUrl, `i2v_${task.id}`);
      await this.updateProgress(task, 92);

      // Voiceover: TTS narration merged into the generated video
      if (dto.voiceover) {
        try {
          const ttsText = (dto.voiceover_text || prompt || '').slice(0, 500);
          if (ttsText) {
            const voice = dto.tts_voice || (/[\u4e00-\u9fa5]/.test(ttsText) ? 'xingyu' : 'alloy');
            const audioBuf = await this.aiService.generateTTS({ text: ttsText, voice, speed: 1.0 });
            if (audioBuf && audioBuf.byteLength > 0) {
              const outputDir = path.resolve(process.cwd(), 'output');
              const ttsPath = path.join(outputDir, `tts_${task.id}_${Date.now()}.mp3`);
              fs.writeFileSync(ttsPath, Buffer.from(audioBuf));
              const localAbs = localUrl.startsWith('/static/')
                ? path.join(outputDir, path.basename(localUrl))
                : localUrl;
              const subPath = await this.buildVoiceSubtitles(ttsText, ttsPath, task.id);
              const voicedPath = await this.ffmpeg.compositeVideoWithAudio(
                localAbs, ttsPath, duration || 5,
                path.join(outputDir, `i2v_${task.id}_voiced_${Date.now()}.mp4`),
                subPath,
              );
              if (voicedPath && fs.existsSync(voicedPath)) {
                localUrl = `/static/${path.basename(voicedPath)}`;
                this.logger.log(`任务 ${task.id} 图生视频配音完成${subPath ? ' + 字幕烧录' : ''}`);
              }
            }
          }
        } catch (voErr: any) {
          this.logger.warn(`任务 ${task.id} 配音失败，保留无声版本: ${voErr.message}`);
        }
      }

      const file = await this.mediaRepo.save({
        user_id: userId,
        task_id: task.id,
        type: 'video',
        url: localUrl,
        original_name: path.basename(localUrl),
        mime_type: 'video/mp4',
      });

      task.status = 'completed';
      task.output_data = JSON.stringify({ id: file.id, url: localUrl });
      task.credits_charged = true;
      task.completed_at = new Date();
      await this.updateProgress(task, 100);
      await this.finalizeTask(task);
      this.logger.log(`任务 ${task.id} 图生视频完成`);
      // C：异步自动生成封面（不阻塞任务收尾，失败静默降级）
      void this.generateAutoCover(task.id, {
        coverPrompt: dto.cover_prompt,
        videoPrompt: prompt || '',
        style,
        ratio: ratio || '9:16',
      });
    } catch (err: any) {
      task.status = 'failed';
      task.error_msg = friendlyMessage(err);
      task.error_code = toFriendlyError(err).code;
      task.completed_at = new Date();
      if (task.credit_cost > 0 && !task.credits_charged) {
        await this.creditsService.refund(task.user_id, task.credit_cost, `gen_i2v_${task.id}`);
        task.credits_charged = true;
      }
      await this.finalizeTask(task);
      this.logger.warn(`任务 ${task.id} 图生视频失败，已${task.credit_cost > 0 ? '退款' : '处理'}: ${err.message}`);
    }
  }

  async listTasks(userId: number, page = 1, limit = 20, type = '', status = '') {
    const where: any = { user_id: userId };
    if (type) where.type = type;
    if (status) where.status = status;
    const [items, total] = await this.taskRepo.findAndCount({
      where,
      order: { created_at: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items, total, page, limit };
  }

  /** Studio 画布轮询单个生成任务：只返回本人任务，字段与列表接口一致 */
  async getTask(userId: number, taskId: number) {
    const task = await this.taskRepo.findOne({ where: { id: taskId, user_id: userId } });
    if (!task) throw new BadRequestException('任务不存在');
    return task;
  }

  async retryTask(userId: number, taskId: number) {
    const task = await this.taskRepo.findOne({ where: { id: taskId, user_id: userId } });
    if (!task) throw new BadRequestException('任务不存在');
    if (task.status !== 'failed') throw new BadRequestException('只能重试失败的任务');
    // M5 连带：类型校验必须前置 —— 否则非法 type 会先扣费再抛错（钱扣着 + 卡 processing）
    if (task.type !== 'image' && task.type !== 'video') {
      throw new BadRequestException('不支持的任务类型');
    }
    const input = JSON.parse(task.input_data || '{}');
    const user = await this.userRepo.findOne({ where: { id: task.user_id } });
    if (!user || user.credits < (task.credit_cost || 0)) {
      throw new BadRequestException('积分不足，无法重试');
    }

    // 复用原任务行直接重新执行：不创建新任务
    // generate 语义：credits_charged=true = 已结清（成功不退 / 失败已退款）。
    // M5-generate：重试前恢复扣费状态 ——
    // - true（上次失败已退款）→ 补扣 + 置 false（回到「扣着未结清」）+ 清退款去重 key
    //   （否则本次失败时 refund 会被 refundedKeys 去重挡住 → 用户白扣钱）；
    // - false（crash-resume，钱仍扣着）→ 不重复扣。
    if ((task.credit_cost || 0) > 0 && task.credits_charged) {
      const refundKey = `gen_${task.type === 'image' ? 't2i' : (input.image_url ? 'i2v' : 't2v')}_${task.id}`;
      const ok = await this.creditsService.charge(task.user_id, task.credit_cost);
      if (!ok) {
        throw new BadRequestException('积分不足，无法重试');
      }
      task.credits_charged = false;
      await this.creditsService.clearRefundKey(refundKey);
    }
    task.status = 'processing';
    task.error_msg = '';
    task.progress = 0;
    task.completed_at = undefined as any;
    await this.taskRepo.save(task);

    if (task.type === 'image') {
      void this.enqueue(() => this.runTextToImage(userId, task.id, input), task.id).catch((err: any) => {
        this.logger.error(`[后台] 重试文生图任务 ${task.id} 异常: ${err.message}`);
      });
    } else if (task.type === 'video') {
      if (input.image_url) {
        void this.enqueue(() => this.runImageToVideo(userId, task.id, input), task.id).catch((err: any) => {
          this.logger.error(`[后台] 重试图生视频任务 ${task.id} 异常: ${err.message}`);
        });
      } else {
        void this.enqueue(() => this.runTextToVideo(userId, task.id, input), task.id).catch((err: any) => {
          this.logger.error(`[后台] 重试文生视频任务 ${task.id} 异常: ${err.message}`);
        });
      }
    } else {
      throw new BadRequestException('不支持的任务类型');
    }
    return { taskId: task.id, status: 'processing' };
  }

  async smartDescribe(userId: number, dto: { images: string[]; mode?: 'video' | 'i2i'; roles?: string[]; structured?: string[] }) {
    const { images } = dto;
    if (!images || images.length === 0) {
      throw new BadRequestException('请提供至少一张图片');
    }
    if (images.length > 9) {
      throw new BadRequestException('最多支持9张图片');
    }

    try {
      const description = await this.aiService.generateSmartDescription(
        images,
        dto.mode || 'video',
        dto.roles,
        dto.structured,
      );
      return { description };
    } catch (err: any) {
      throw new BadRequestException(`智能描述生成失败: ${err.message}`);
    }
  }

  // ─── 百度百科搜索 ──────────────────────────────────
  private async searchBaike(keyword: string): Promise<string | null> {
    try {
      const name = keyword.replace(/角色|人物|鸣潮|原神|崩坏|星穹铁道/gi, '').trim() || keyword;
      const nameClean = encodeURIComponent(name);
      const urls = [
        `https://baike.baidu.com/item/${nameClean}`,
        `https://baike.baidu.com/view/${nameClean}`,
      ];
      const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://baike.baidu.com/',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      };

      // 方案1: axios 直接请求
      let text = '';
      for (const url of urls) {
        this.logger.log(`[百度百科] axios 尝试: ${url}`);
        try {
          const resp = await axios.get(url, { timeout: 8000, headers });
          if (resp.status !== 200) continue;
          const html: string = resp.data;
          const metaMatch = html.match(/<meta\s+name="description"\s+content="([^"]+)"/i);
          if (metaMatch) text += metaMatch[1] + ' ';
          const paraRegex = /<div\s+class="para"[^>]*>([\s\S]*?)<\/div>/gi;
          let m; let c = 0;
          while ((m = paraRegex.exec(html)) !== null && c < 5) {
            const clean = m[1].replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, ' ').trim();
            if (clean.length > 20) { text += clean + ' '; c++; }
          }
          text = text.replace(/\s+/g, ' ').trim();
          if (text.length >= 30) break;
          text = '';
        } catch { continue; }
      }

      // 方案2: axios 失败，降级 Playwright 无头浏览器
      if (text.length < 30) {
        this.logger.log(`[百度百科] axios 失败，降级 Playwright 无头浏览器: ${name}`);
        try {
          const scriptPath = path.join(__dirname, '..', '..', '..', 'scripts', 'baike-fetcher.js');
          const { stdout } = await execFileAsync('node', [scriptPath, name], { timeout: 30000 });
          const out = stdout.trim();
          if (out.length >= 30) {
            text = out;
            this.logger.log(`[百度百科] Playwright 获取到 ${text.length} 字`);
          }
        } catch (e: any) {
          this.logger.warn(`[百度百科] Playwright 也失败: ${e.message}`);
        }
      }

      if (text.length < 30) {
        this.logger.warn(`[百度百科] 内容太少(${text.length}字)，跳过`);
        return null;
      }
      this.logger.log(`[百度百科] 获取到 ${text.length} 字: ${text.slice(0, 100)}...`);
      return text;
    } catch (err: any) {
      this.logger.warn(`[百度百科] 搜索失败: ${err.message}`);
      return null;
    }
  }

  // ─── T2I 策略：文字→图片 ─────────────────────────────
  private styleInstruction(style?: string): string {
    return style === 'anime'
      ? '用户当前选择【动漫风格】：描述必须采用日系动画/二次元插画质感（赛璐璐、厚涂、线稿均可），可自由使用动漫风格词汇。'
      : '用户当前选择【写实风格】：描述必须采用写实真人实拍、摄影质感，人物/场景/物品按真实世界材质与光影描述；严禁出现动漫、二次元、插画、厚涂、线稿、立绘、卡通、赛璐璐、日系动画等动漫风格词汇，画面中的角色一律是真实人物。';
  }

  private async handleT2i(prompt: string, images?: string[], style?: string) {
    this.logger.log(`[T2I] 文字→图片智能规划: "${prompt}"`);

    let imageDescription = '';
    if (images && images.length > 0) {
      try { imageDescription = await this.aiService.generateSmartDescription(images); }
      catch (err) { this.logger.warn(`[T2I] 图片分析失败: ${err.message}`); }
    }

    // 第一步：尝试百度百科获取真实资料
    const baikeData = await this.searchBaike(prompt);
    let referenceText = '';
    if (baikeData) {
      referenceText = `以下是从百度百科获取的角色资料（真实来源，优先采用）：\n${baikeData}`;
      if (imageDescription) referenceText += `\n\n以下是从用户提供的图片中提取的内容：\n${imageDescription}`;
    } else if (imageDescription) {
      referenceText = `以下是从用户提供的图片中提取的内容：\n${imageDescription}`;
    }

    if (referenceText) {
      // 有真实资料，直接基于资料生成 prompt
      const buildPrompt = `你是一个AI绘图Prompt构建专家。

用户提供了角色的真实资料（来自百度百科或参考图片）。你需要基于这些资料，生成一段高质量的文生图模型提示词。

${this.styleInstruction(style)}

要求：
1. 必须严格基于提供的资料描述角色，不要额外编造
2. 如果资料信息不足，用泛化描述填补（如"身着某风格服装"），不要编造具体细节
3. 补全构图信息：视角（全身/半身/特写）、光线风格
4. 输出150-300字，直接作为文生图提示词
5. 不要解释、不要引号、不要前缀`;

      return await this.aiService.chatCompletion([
        { role: 'system', content: buildPrompt },
        { role: 'user', content: `${referenceText}\n\n用户关键词：${prompt}\n\n请基于以上资料，生成一段文生图提示词。` }
      ], { temperature: 0.5, maxTokens: 1500 });
    }

    // 第二步：没有百科资料，用 LLM 知识分析
    const analysisPrompt = `${this.styleInstruction(style)}

你是一个角色描述分析专家。用户输入一个角色名或关键词，你需要：

1. 先回忆你对这个角色/主体的所有认知（来自训练数据）
2. 逐项列出以下细节，并用【确定】/【推测】标注你的确信度：

【外貌】发色、发型、瞳色、肤色、脸型、身高体型、特殊特征
【服装】上衣款式及颜色、下装、鞋履、首饰、武器/道具
【气质】表情、神态、常见姿态、标志性动作
【场景】常见的背景设定、光影氛围

格式要求：
- 【确定】表示你有明确的训练数据依据
- 【推测】表示你的合理推断
- 最后用一句话总结你最确定的5个核心特征`;

    const analysisResult = await this.aiService.chatCompletion([
      { role: 'system', content: analysisPrompt },
      { role: 'user', content: `请分析角色：${prompt}\n\n基于你的训练数据，逐项标注确定和推测的细节。` }
    ], { temperature: 0.3, maxTokens: 1000 });

    this.logger.log(`[T2I] LLM分析结果: ${analysisResult?.slice(0, 200)}...`);

    // 第三步：基于分析结果生成 prompt
    const buildPrompt = `你是一个AI绘图Prompt构建专家。

你会收到一份角色分析报告，其中标注了【确定】和【推测】的细节。

${this.styleInstruction(style)}

构建规则：
1. 【确定】的细节原样保留，优先放在前面
2. 【推测】的细节用更泛化的描述（如"深色系服装"而非具体颜色）
3. 不确定的细节不要编造具体数字/颜色/名称
4. 补全构图信息：视角、光线风格
5. 输出150-300字，直接作为文生图提示词
6. 不要标注【确定】/【推测】标记，不要解释、不要引号、不要前缀`;

    return await this.aiService.chatCompletion([
      { role: 'system', content: buildPrompt },
      { role: 'user', content: `角色分析报告：\n${analysisResult}\n\n请基于以上分析，生成一段高质量文生图提示词。` }
    ], { temperature: 0.5, maxTokens: 1500 });
  }

  // ─── T2V 策略：文字→视频 ─────────────────────────────
  private async handleT2v(prompt: string, images?: string[], style?: string) {
    this.logger.log(`[T2V] 文字→视频智能规划: "${prompt}"`);

    let imageDescription = '';
    if (images && images.length > 0) {
      try { imageDescription = await this.aiService.generateSmartDescription(images); }
      catch (err) { this.logger.warn(`[T2V] 图片分析失败: ${err.message}`); }
    }

    const systemPrompt = `你是一个AI视频分镜创意专家。

用户输入一段创意描述，你将其扩展成适合视频生成的动态场景描述。

${this.styleInstruction(style)}

请包含以下要素：
1. 场景设定：时间、地点、环境氛围（如黄昏街道、晨雾森林）
2. 角色动态：出场方式、动作流程、表情变化（至少2个关键帧变化）
3. 镜头语言：景别（远景/中景/特写）、运镜方式（推/拉/摇/移/环绕）
4. 光线氛围：光线变化、色调、特效（雨/雪/光晕/粒子）

规则：
- 突出"动态"——这要用于生成视频，不是静态图片
- 保持用户核心理念不变
- 100-200字
- 如果提供了图片分析结果，必须结合图片内容`;

    return await this.aiService.chatCompletion([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: imageDescription
        ? `图片内容分析：${imageDescription}\n\n用户创意：${prompt}\n\n请结合图片内容和用户创意，生成一段详细的视频分镜描述。`
        : `用户创意：${prompt}\n\n请将这个简短的创意扩展成一段详细的视频分镜描述，包含场景、角色动态、镜头运动等。` }
    ], { temperature: 0.7, maxTokens: 1500 });
  }

  // ─── I2V 策略：图片→视频 ─────────────────────────────
  private async handleI2v(prompt: string, images?: string[], style?: string) {
    this.logger.log(`[I2V] 图片→视频智能规划: "${prompt}"`);

    if (!images || images.length === 0) {
      this.logger.warn('[I2V] 没有参考图片，降级为T2V');
      return this.handleT2v(prompt, images, style);
    }

    let imageDescription = '';
    try { imageDescription = await this.aiService.generateSmartDescription(images); }
    catch (err: any) { this.logger.warn(`[I2V] 图片分析失败: ${err.message}`); }

    if (!imageDescription) {
      this.logger.warn('[I2V] 图片分析无结果，降级为T2V');
      return this.handleT2v(prompt, images, style);
    }

    const systemPrompt = `你是一个AI视频动作指导专家。用户提供了参考图片的分析结果和一段文字描述。

你需要基于图片分析结果，规划一段连贯的视频动作描述，让图片内容"动起来"。

${this.styleInstruction(style)}

请包含以下要素：
1. 画面主体：保持与参考图一致的角色位置、姿态、表情
2. 动作设计：以细微动作为主（转头、眨眼、呼吸起伏、衣摆飘动、发丝飘动）
3. 镜头调度：缓慢推近、环绕、平移（避免剧烈运动）
4. 氛围延续：保持参考图的光影、色调、环境一致性

规则：
- 必须保持角色形象和场景与参考图一致
- 动作要自然流畅，避免剧烈变化
- 如果用户有文字描述，结合描述规划具体动作
- 100-200字`;

    return await this.aiService.chatCompletion([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `图片内容分析：${imageDescription}\n\n用户描述：${prompt}\n\n请结合图片内容，规划一段自然的视频动作描述。` }
    ], { temperature: 0.7, maxTokens: 1500 });
  }

  // ─── C：视频自动封面（文生图）────────────────────────
  /**
   * 视频任务 completed 后异步生成封面，写 cover_url（D-C1：免费，不扣积分）。
   * 开关 system_configs.auto_cover_enabled（默认 1；0 = 零调用）。
   * 封面 prompt 优先用 smart-plan 输出的 cover_prompt（D-C2），否则取视频 prompt 提炼。
   * 失败只打 warn，绝不影响视频任务状态（cover_url 留空走 tint 占位）。
   */
  private async generateAutoCover(taskId: number, opts: { coverPrompt?: string; videoPrompt?: string; style?: string; ratio?: string }) {
    try {
      if (!(await this.isAutoCoverEnabled())) return;
      const task = await this.taskRepo.findOne({ where: { id: taskId } });
      if (!task || task.status !== 'completed' || task.cover_url) return;
      const base = (opts.coverPrompt || opts.videoPrompt || '').trim();
      if (!base) { this.logger.warn(`任务 ${taskId} 无封面素材 prompt，跳过封面`); return; }
      const coverPrompt = this.buildCoverImagePrompt(base, opts.style, opts.ratio);
      const { width, height } = this.coverSize(opts.ratio);
      const urls = await this.aiService.generateImage({
        prompt: coverPrompt,
        negativePrompt: 'no text, no subtitles, no watermark, no collage, no grid of multiple images',
        style: opts.style === 'anime' ? 'anime' : 'realistic',
        numImages: 1,
        width,
        height,
      });
      const remote = urls && urls[0];
      if (!remote || !remote.startsWith('http')) { this.logger.warn(`任务 ${taskId} 封面生成未返回有效图片，保留占位`); return; }
      const localUrl = await this.downloadToLocal(remote, `cover_${taskId}`);
      if (!localUrl.startsWith('/static/')) { this.logger.warn(`任务 ${taskId} 封面下载失败，保留占位: ${localUrl}`); return; }
      task.cover_url = localUrl;
      // 同款防复活：任务行若在封面生成期间被删，UPDATE affected=0（save 会 upsert 复活行）
      const upd = await this.taskRepo.update(taskId, { cover_url: localUrl });
      if (!upd.affected) {
        this.logger.log(`任务 ${taskId} 封面生成期间被删除，丢弃封面 ${localUrl}（文件走 30 天孤儿清理）`);
        return;
      }
      this.logger.log(`任务 ${taskId} 自动封面完成: ${localUrl}`);
    } catch (err: any) {
      this.logger.warn(`任务 ${taskId} 自动封面失败（忽略，不影响视频）: ${err.message}`);
    }
  }

  /**
   * 封面开关（system_configs.auto_cover_enabled）：缺省=开（D-C1 免费），'0'/'false'=关（零调用）。
   * ⚠️ 不能用 creditsService.getConfigInt——它 `n>0` 才返回配置值，'0' 会回退默认 1 永远关不掉。
   */
  private async isAutoCoverEnabled(): Promise<boolean> {
    try {
      const rows: any = await this.entityManager.query(
        "SELECT config_value FROM system_configs WHERE config_key = 'auto_cover_enabled' LIMIT 1",
      );
      const v = rows?.[0]?.config_value;
      if (v === undefined || v === null || v === '') return true;
      return !(String(v) === '0' || String(v).toLowerCase() === 'false');
    } catch {
      return true;
    }
  }

  /** C.5 封面 prompt 工程：主体句 + cinematic keyframe + 风格后缀 + 比例后缀（负向约束走 generateImage 的 negativePrompt） */
  private buildCoverImagePrompt(base: string, style?: string, ratio?: string): string {
    const subject = base.replace(/\s+/g, ' ').trim().slice(0, 500);
    const styleSuffix = style === 'anime'
      ? 'anime key visual, vivid colors, cel shading, studio-quality illustration'
      : 'photorealistic film still, shallow depth of field, natural lighting, 35mm photography';
    const ratioSuffix = ratio === '16:9' ? 'wide 16:9 composition'
      : ratio === '1:1' ? 'square composition'
      : ratio === '4:3' ? 'wide 4:3 composition'
      : ratio === '3:4' ? 'vertical 3:4 composition'
      : 'vertical 9:16 composition';
    return `${subject}, cinematic keyframe, key moment composition, rule of thirds, ${styleSuffix}, ${ratioSuffix}, high detail`;
  }

  /** 封面尺寸（近似档位，generateImageWithTongyi 会映射到模型支持尺寸） */
  private coverSize(ratio?: string): { width: number; height: number } {
    if (ratio === '16:9') return { width: 1920, height: 1080 };
    if (ratio === '1:1') return { width: 1024, height: 1024 };
    if (ratio === '4:3') return { width: 1440, height: 1080 };
    if (ratio === '3:4') return { width: 1080, height: 1440 };
    return { width: 1080, height: 1920 };
  }

  // ─── 智能规划主入口：三路分发 ─────────────────────────
  async smartPlan(userId: number, dto: { prompt: string; images?: string[]; mode?: string; style?: string; duration?: number; voiceoverType?: string }) {
    const { prompt, images, style } = dto;
    const mode = dto.mode || 't2i';
    const duration = Number(dto.duration) > 0 ? Number(dto.duration) : undefined;
    const voiceoverType = dto.voiceoverType === 'narration' ? 'narration' : 'character';
    if (!prompt || prompt.trim().length < 2) {
      throw new BadRequestException('请提供至少2个字的描述');
    }

    try {
      let enhancedPrompt: string | undefined;

      switch (mode) {
        case 't2i':
          enhancedPrompt = await this.handleT2i(prompt, images, style);
          break;
        case 't2v':
          enhancedPrompt = await this.handleT2v(prompt, images, style);
          break;
        case 'i2v':
          enhancedPrompt = await this.handleI2v(prompt, images, style);
          break;
        default:
          enhancedPrompt = await this.handleT2i(prompt, images, style);
      }

      // 视频模式：配音词（原有）与封面 prompt（D-C2 新增）并行生成，不增加总时长
      let voiceover: string | undefined;
      let coverPrompt: string | undefined;
      if (mode === 't2v' || mode === 'i2v') {
        const finalPrompt = enhancedPrompt || prompt;
        [voiceover, coverPrompt] = await Promise.all([
          this.buildVoiceover(prompt, finalPrompt, duration, voiceoverType).catch(() => undefined),
          this.buildCoverPromptText(finalPrompt).catch(() => undefined),
        ]);
      }

      return {
        prompt: enhancedPrompt || prompt,
        voiceover,
        cover_prompt: coverPrompt,
        original_prompt: prompt,
        mode,
        voiceover_type: voiceoverType,
      };
    } catch (err: any) {
      this.logger.error(`[${mode}] 智能规划失败: ${err.message}`);
      return { prompt, original_prompt: prompt, mode };
    }
  }

  /**
   * Generate voiceover text matching the planned video description,
   * capped by the video duration (中文语速约 4 字/秒，留朗读余量).
   * type: 'character' = 角色台词（第一人称），'narration' = 旁白解说（第三人称）
   */
  private async buildVoiceover(creativePrompt: string, finalPrompt: string, duration?: number, type: 'character' | 'narration' = 'character'): Promise<string> {
    const seconds = Number(duration) > 0 ? Math.round(Number(duration)) : 5;
    const maxChars = Math.max(10, Math.floor(seconds * 4));

    const roleRule = type === 'narration'
      ? `1. 写第三人称旁白/解说词（画外音）：以讲述者视角介绍画面，如"这座城在晨光中苏醒""他推开那扇尘封多年的门"
2. 旁白语言要有画面感和感染力，可带疑问与悬念，像纪录片/短视频解说
3. 禁止第一人称角色台词，禁止模拟角色"说出口的话"`
      : `1. 画面描述中有人物/角色时：以该角色口吻写台词（第一人称，像角色在现场说话，可以是对话或独白）
2. 画面中没有人、只有主体（猫/产品/景物等）时：写一句该主体"拟人化"说出口的台词，或角色面向镜头说的口播金句`;

    const sys = `你是一个短剧台词编剧，为 AI 配音写"${type === 'narration' ? '旁白解说词' : '角色台词'}"。用户会给你「画面描述」和「视频时长」，请写一段与画面匹配的${type === 'narration' ? '旁白' : '台词'}。

规则（必须全部满足）：
${roleRule}
3. 内容必须紧扣画面（主体、场景、动作、氛围都要呼应），不得写画面里没有的东西
4. 口语自然、有情绪、像真人说话，可用短句和问句
5. 字数上限：视频约 ${seconds} 秒，中文语速约每秒 4 字，最多 ${maxChars} 字（宁可短，不要读不完）
6. 纯中文，直接输出，不要引号、不要"台词："等前缀、不要任何解释`;

    const result = await this.aiService.chatCompletion([
      { role: 'system', content: sys },
      { role: 'user', content: `画面描述：\n${finalPrompt}\n\n请写一段不超过 ${maxChars} 字的${type === 'narration' ? '旁白解说词' : '角色台词'}。` },
    ], { temperature: 0.7, maxTokens: 500 });

    return (result || '').trim();
  }

  /** D-C2：智能规划顺带产出封面图 prompt（英文单句，只描述画面内容；风格/比例后缀由封面工程追加） */
  private async buildCoverPromptText(finalPrompt: string): Promise<string | undefined> {
    const sys = `你是一名 AI 视频封面分镜师。根据给定的视频画面描述，提炼一张最能代表该视频内容的封面图提示词。

规则：
1. 只输出 1 句英文，不超过 40 个词，必须包含：主体（谁/是什么）、所在场景、最有张力的关键瞬间
2. 主体突出、构图有主次（适合三分法构图）
3. 只描述画面内容，不要风格词（anime/photorealistic 等），不要文字/字幕/水印/多图拼接相关词
4. 严格基于给定描述，不得编造画面中没有的元素
5. 直接输出这句英文，不要引号、不要任何解释`;
    const out = await this.aiService.chatCompletion([
      { role: 'system', content: sys },
      { role: 'user', content: `视频画面描述：\n${finalPrompt}` },
    ], { temperature: 0.6, maxTokens: 300 });
    const text = (out || '').trim().replace(/^["'\s]+|["'\s]+$/g, '');
    return text || undefined;
  }

  /** 可用配音音色列表（CosyVoice 实测） */
  async getTTSVoices() {
    return this.aiService.cosyvoiceVoiceCatalog.map((v) => ({
      id: v.id,
      name: v.name,
      gender: v.gender,
      style: v.style,
    }));
  }

  async deleteTask(userId: number, taskId: number) {
    const task = await this.taskRepo.findOne({ where: { id: taskId, user_id: userId } });
    if (!task) throw new BadRequestException('任务不存在');

    // H1 连带（generate 语义）：charged=false = 用户当前被扣着这笔钱。
    // 删除未结清任务（多为 pending/processing）必须退款，否则删任务即丢积分；
    // completed/failed 均为 charged=true（已结清），不会误退。
    // refund key 与失败路径/重试路径同款，防与在跑 processor 的并发双退（refundedKeys 去重）。
    if ((task.credit_cost || 0) > 0 && !task.credits_charged) {
      const input = JSON.parse(task.input_data || '{}');
      const refundKey = `gen_${task.type === 'image' ? 't2i' : (input.image_url ? 'i2v' : 't2v')}_${task.id}`;
      await this.creditsService.refund(task.user_id, task.credit_cost, refundKey);
      this.logger.log(`删除未结清任务 #${task.id}，已退回 ${task.credit_cost} 积分`);
    }

    const outputDir = path.resolve(process.cwd(), 'output');

    const deleteFiles = (data: any) => {
      if (!data) return;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { return; }
      }
      const urls: string[] = [];
      if (Array.isArray(data)) {
        data.forEach((item: any) => { if (item.url) urls.push(item.url); });
      } else if (data.url) {
        urls.push(data.url);
      } else if (data.video?.url) {
        urls.push(data.video.url);
      } else if (data.images) {
        data.images.forEach((img: any) => { if (img.url) urls.push(img.url); });
      }
      for (const url of urls) {
        if (url.startsWith('/static/')) {
          const filePath = path.join(outputDir, path.basename(url));
          try { if (fs.existsSync(filePath)) { fs.unlinkSync(filePath); this.logger.log(`Deleted file: ${path.basename(url)}`); } }
          catch (e: any) { this.logger.warn(`Failed to delete file ${url}: ${e.message}`); }
        }
      }
    };

    deleteFiles(task.output_data);

    // C：封面文件一并删除（否则成孤儿）
    if (task.cover_url && task.cover_url.startsWith('/static/')) {
      const coverPath = path.join(outputDir, path.basename(task.cover_url));
      try { if (fs.existsSync(coverPath)) fs.unlinkSync(coverPath); }
      catch (e: any) { this.logger.warn(`Failed to delete cover ${task.cover_url}: ${e.message}`); }
    }

    await this.entityManager.query('DELETE FROM task_events WHERE task_id = ?', [taskId]);

    await this.mediaRepo.delete({ task_id: taskId });

    await this.taskRepo.delete({ id: taskId, user_id: userId });

    this.logger.log(`Task ${taskId} and associated data deleted by user ${userId}`);
    return { message: '删除成功' };
  }

  /**
   * 一键清理当前用户全部失败任务（2026-11-09 用户需求：一个个删太慢）。
   * 逐条复用 deleteTask（含文件/封面/task_events/media_files 关联清理）；
   * 只删 status='failed'（已结清 charged=true，不会触发退款路径），processing/pending 不动。
   * 单条失败不中断整体；单次上限 500 条防请求超时，超出让用户再点一次。
   */
  async deleteFailedTasks(userId: number) {
    const tasks = await this.taskRepo.find({
      where: { user_id: userId, status: 'failed' },
      order: { id: 'DESC' },
      take: 500,
    });
    if (!tasks.length) return { deleted: 0, requested: 0, remaining: 0, errors: [] as string[] };
    let deleted = 0;
    const errors: string[] = [];
    for (const t of tasks) {
      try {
        await this.deleteTask(userId, t.id);
        deleted++;
      } catch (e: any) {
        errors.push(`#${t.id}: ${e.message}`);
        this.logger.warn(`批量清理失败任务 #${t.id} 出错: ${e.message}`);
      }
    }
    const remaining = await this.taskRepo.count({ where: { user_id: userId, status: 'failed' } });
    this.logger.log(`[batch] 用户 ${userId} 一键清理失败任务: deleted=${deleted}/${tasks.length}, remaining=${remaining}`);
    return { deleted, requested: tasks.length, remaining, errors };
  }

  private async downloadToLocal(url: string, prefix: string): Promise<string> {
    if (!url.startsWith('http')) return url;
    const outputDir = path.resolve(process.cwd(), 'output');
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
    const ext = path.extname(url.split('?')[0]) || '.mp4';
    const filename = `${prefix}_${Date.now()}${ext}`;
    const localPath = path.join(outputDir, filename);
    try {
      await downloadToFile(url, localPath, { timeoutMs: 60000 });
      this.logger.log(`Downloaded to local: ${filename}`);
      return `/static/${filename}`;
    } catch (err: any) {
      this.logger.warn(`Download failed, using original URL: ${err.message}`);
      return url;
    }
  }
}
