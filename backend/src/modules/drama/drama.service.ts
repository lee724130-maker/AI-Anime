import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull } from 'typeorm';
import { InjectQueue } from '@nestjs/bull';
import { DramaProject } from './drama-project.entity';
import { DramaOutline } from './drama-outline.entity';
import { DramaEpisode } from './drama-episode.entity';
import { DramaSegment } from './drama-segment.entity';
import { DramaSegmentCandidate } from './drama-segment-candidate.entity';
import { DramaAsset } from './drama-asset.entity';
import { GlobalAsset } from '../global-asset/global-asset.entity';
import { PromptTemplateService } from '../admin/prompt-template.service';
import { AIServiceUtil } from '../../utils/ai-service.util';
import { FFmpegUtil } from '../../utils/ffmpeg.util';
import { downloadToFile } from '../../common/utils/safe-download.util';
import { CreditsService } from '../credits/credits.service';
import type { Queue } from 'bull';
import * as fs from 'fs';
import * as path from 'path';
import axios from 'axios';

/**
 * 分镜时长纪律（A14，2026-11-04）
 * 出处：`桌面\剪辑应用\AI漫剧分镜与提示词模板.md` §二 —— 单镜头目标 4~5 秒，绝对上限 15 秒。
 * 目标区间之外（6~15 秒）只告警不拒绝：AI 拆分与人工编辑都可能合理落在区间外，硬拦会把可用镜头挡掉；
 * 但越过 15 秒一律拒绝——超长镜头的正确做法是拆成多个片段，而不是丢进生成队列白烧积分。
 */
const SEG_DURATION_TARGET_MIN = 4;
const SEG_DURATION_TARGET_MAX = 5;
const SEG_DURATION_HARD_MAX = 15;
const SEG_DURATION_MIN = 1;

/**
 * `PUT /api/drama/episodes/:eid/segments/:sid` 允许写入的字段白名单。
 * 为什么要显式列：控制器标的是内联 `Partial<{...}>`，TS 类型运行时被擦除，
 * 而 `main.ts` 的全局 `ValidationPipe({whitelist:true})` 依赖 class-validator 元数据——对内联类型不生效。
 * 少了这道白名单，客户端可以直接把片段写成 `status:'completed'` 或指向任意 `video_url`。
 */
const SEGMENT_EDITABLE_FIELDS = [
  'prompt', 'prompt_cn', 'duration', 'character_refs', 'prop_refs', 'scene_refs',
] as const;

/**
 * 看板用的单项目进度聚合结果（`GET /api/drama/board` 的 projects[].progress）。
 * 提到模块作用域并 export：tsconfig 开了 `declaration: true`，
 * 接口若定义在方法内部，公开方法的返回类型无法被声明文件引用（TS4053/4055）。
 */
export interface DramaBoardProgress {
  episodes_total: number;
  episodes_done: number;
  /** stitch_status = 'stitching'，正在合成 */
  episodes_stitching: number;
  episodes_failed: number;
  /** 未开始合成的集数（含 pending 与任何未识别的新状态值） */
  episodes_pending: number;
  /** video_url 非空的分集数，即「已出成片」 */
  videos_ready: number;
  duration_total: number;
  segments_total: number;
  segments_done: number;
  segments_running: number;
  segments_failed: number;
  segments_pending: number;
  assets_total: number;
  /** 按「有没有图」计，与 status 是两个维度，可能和 assets_failed 有交集 */
  assets_ready: number;
  assets_failed: number;
  /** 加权流水线完成度 0~100，权重见 getBoard 内注释 */
  percent: number;
}

/**
 * 单集片段分桶计数（`GET /api/drama/:id/episodes/board` 的 episodes[].segments）。
 * 与 DramaBoardProgress 同理必须放模块作用域并 export：tsconfig 开了 declaration:true，
 * 接口定义在方法内部会让公开方法的返回类型无法被声明文件引用（TS4053/4055）。
 */
export interface EpisodeSegmentCounts {
  total: number;
  done: number;
  running: number;
  failed: number;
  pending: number;
  /** 该集下已有 video_url 的片段数（片段级成片，与集级 video_url 不同维度） */
  vids: number;
}

@Injectable()
export class DramaService {
  private readonly logger = new Logger(DramaService.name);

  /** 进行中的片段生成集合（防连点/重复提交导致重复扣费与重复生成） */
  private runningSegments = new Set<number>();

  constructor(
    @InjectRepository(DramaProject)
    private readonly projectRepo: Repository<DramaProject>,
    @InjectRepository(DramaOutline)
    private readonly outlineRepo: Repository<DramaOutline>,
    @InjectRepository(DramaEpisode)
    private readonly episodeRepo: Repository<DramaEpisode>,
    @InjectRepository(DramaSegment)
    private readonly segmentRepo: Repository<DramaSegment>,
    @InjectRepository(DramaAsset)
    private readonly assetRepo: Repository<DramaAsset>,
    @InjectRepository(DramaSegmentCandidate)
    private readonly candidateRepo: Repository<DramaSegmentCandidate>,
    @InjectRepository(GlobalAsset)
    private readonly globalAssetRepo: Repository<GlobalAsset>,
    private readonly aiService: AIServiceUtil,
    private readonly templateService: PromptTemplateService,
    private readonly ffmpeg: FFmpegUtil,
    private readonly credits: CreditsService,
    @InjectQueue('drama-segment')
    private readonly segmentQueue: Queue,
  ) {}

  /** 短剧工作室积分扣费规则（供前端展示） */
  getDramaCreditRules() {
    return this.credits.getDramaCreditRules();
  }

  async list(userId: number, page = 1, limit = 20) {
    const [items, total] = await this.projectRepo.findAndCount({
      where: { user_id: userId },
      order: { updated_at: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    const projectIds = items.map(p => p.id);
    let coverMap: Record<number, string | null> = {};
    if (projectIds.length) {
      const episodes = await this.episodeRepo
        .createQueryBuilder('ep')
        .select(['ep.project_id', 'ep.video_url'])
        .where('ep.project_id IN (:...ids)', { ids: projectIds })
        .andWhere('ep.video_url IS NOT NULL')
        .orderBy('ep.episode_no', 'ASC')
        .getMany();
      for (const ep of episodes) {
        if (!coverMap[ep.project_id]) coverMap[ep.project_id] = ep.video_url;
      }
      const missingIds = projectIds.filter(id => !coverMap[id]);
      if (missingIds.length) {
        const segments = await this.segmentRepo
          .createQueryBuilder('seg')
          .innerJoin(DramaEpisode, 'ep', 'ep.id = seg.episode_id AND ep.project_id IN (:...ids)', { ids: missingIds })
          .select(['ep.project_id AS project_id', 'seg.video_url AS video_url'])
          .where('seg.video_url IS NOT NULL')
          .orderBy('ep.project_id, ep.episode_no, seg.segment_no', 'ASC')
          .limit(missingIds.length * 3)
          .getRawMany();
        for (const seg of segments) {
          if (!coverMap[seg.project_id]) coverMap[seg.project_id] = seg.video_url;
        }
      }
    }
    const result = items.map(p => ({
      ...p,
      cover_url: p.cover_url || coverMap[p.id] || null,
    }));
    return { items: result, total, page, limit };
  }

  /**
   * 制片看板聚合（2026-11-30，配合 /drama 看板改造新增，只读）
   *
   * 为什么需要它：改造前列表页只有一行 status 文字，完全看不出制作进度；
   * 而 Episodes.tsx 为了算每集的片段完成度，对**每一集**单独发一次
   * `GET /episodes/:id/segments`（12 集 = 12 次请求，典型 N+1）。
   * 看板要显示真实进度，放在前端拼必然 N+1，所以收到后端一次算完。
   *
   * 开销：固定 4~6 条 SQL（项目 1 + 分集/片段/资产聚合各 1 + 封面回落 1~2），
   * 与项目数、集数、片段数无关。全程只读，不改表、不写行。
   *
   * ⚠️ 必须兼容生产 MySQL **5.7.43**（本地是 8.4.9，两边已经因排序规则踩过一次坑，
   * 见 cleanup.service.ts 的注释）。所以这里：不用 CTE、不用窗口函数、
   * 不写任何 `utf8mb4_0900_*` COLLATE；`SUM(<布尔表达式>)` 是 5.7/8.x 都支持的写法。
   *
   * 状态分桶策略：只显式识别「完成」与「失败」两组已知值，**其余一律计入待处理/在制**。
   * 这样将来后端新增一个状态值时，看板的数字不会凭空减少（宁可低估进度也不虚报）。
   */
  async getBoard(userId: number, limit = 100) {
    const DONE = new Set(['completed', 'done']);
    const FAILED = new Set(['failed', 'error']);
    const RUNNING = new Set(['generating', 'running', 'processing', 'queued']);

    const projects = await this.projectRepo.find({
      where: { user_id: userId },
      order: { updated_at: 'DESC' },
      take: Math.min(Math.max(Number(limit) || 100, 1), 200),
    });
    const ids = projects.map(p => p.id);

    type Prog = DramaBoardProgress;
    const prog = new Map<number, Prog>();
    for (const id of ids) {
      prog.set(id, {
        episodes_total: 0, episodes_done: 0, episodes_stitching: 0, episodes_failed: 0,
        episodes_pending: 0, videos_ready: 0, duration_total: 0,
        segments_total: 0, segments_done: 0, segments_running: 0, segments_failed: 0, segments_pending: 0,
        assets_total: 0, assets_ready: 0, assets_failed: 0, percent: 0,
      });
    }

    if (ids.length) {
      // raw query() 不认 TypeORM 的 :...ids 展开语法，必须自己铺 ? 占位符
      const ph = ids.map(() => '?').join(',');
      const db = this.projectRepo.manager;

      const epRows: Array<{ project_id: number; stitch_status: string; n: string; vids: string; dur: string }> =
        await db.query(
          `SELECT project_id, stitch_status,
                  COUNT(*) AS n,
                  SUM(video_url IS NOT NULL AND video_url <> '') AS vids,
                  COALESCE(SUM(duration), 0) AS dur
           FROM drama_episodes
           WHERE project_id IN (${ph})
           GROUP BY project_id, stitch_status`, ids);

      const segRows: Array<{ project_id: number; st: string; n: string }> = await db.query(
        `SELECT ep.project_id AS project_id, s.status AS st, COUNT(*) AS n
         FROM drama_segments s
         INNER JOIN drama_episodes ep ON ep.id = s.episode_id
         WHERE ep.project_id IN (${ph})
         GROUP BY ep.project_id, s.status`, ids);

      // assets_ready 按「有没有图」算，与 status 是两个维度（前端 Assets 页也是这么判的），
      // 所以 ready 与 failed 可能来自同一行，这里刻意不做互斥。
      const assetRows: Array<{ project_id: number; status: string; n: string; imgs: string }> = await db.query(
        `SELECT project_id, status,
                COUNT(*) AS n,
                SUM(image_url IS NOT NULL AND image_url <> '') AS imgs
         FROM drama_assets
         WHERE project_id IN (${ph})
         GROUP BY project_id, status`, ids);

      for (const r of epRows) {
        const p = prog.get(Number(r.project_id)); if (!p) continue;
        const n = Number(r.n) || 0;
        p.episodes_total += n;
        if (DONE.has(r.stitch_status)) p.episodes_done += n;
        else if (FAILED.has(r.stitch_status)) p.episodes_failed += n;
        else if (r.stitch_status === 'stitching') p.episodes_stitching += n;
        else p.episodes_pending += n;
        p.videos_ready += Number(r.vids) || 0;
        p.duration_total += Number(r.dur) || 0;
      }
      for (const r of segRows) {
        const p = prog.get(Number(r.project_id)); if (!p) continue;
        const n = Number(r.n) || 0;
        p.segments_total += n;
        if (DONE.has(r.st)) p.segments_done += n;
        else if (FAILED.has(r.st)) p.segments_failed += n;
        else if (RUNNING.has(r.st)) p.segments_running += n;
        else p.segments_pending += n;
      }
      for (const r of assetRows) {
        const p = prog.get(Number(r.project_id)); if (!p) continue;
        const n = Number(r.n) || 0;
        p.assets_total += n;
        if (FAILED.has(r.status)) p.assets_failed += n;
        p.assets_ready += Number(r.imgs) || 0;
      }

      // 封面回落链与 list() 保持一致：项目自带 → 首个有片的分集 → 首个有片的片段
      const coverMap: Record<number, string> = {};
      const epCovers: Array<{ project_id: number; url: string }> = await db.query(
        `SELECT ep.project_id AS project_id, ep.video_url AS url
         FROM drama_episodes ep
         WHERE ep.project_id IN (${ph}) AND ep.video_url IS NOT NULL AND ep.video_url <> ''
         ORDER BY ep.project_id, ep.episode_no ASC`, ids);
      for (const r of epCovers) {
        const k = Number(r.project_id);
        if (!coverMap[k]) coverMap[k] = r.url;
      }
      const missing = ids.filter(id => !coverMap[id] && !projects.find(x => x.id === id)?.cover_url);
      if (missing.length) {
        const ph2 = missing.map(() => '?').join(',');
        const segCovers: Array<{ project_id: number; url: string }> = await db.query(
          `SELECT ep.project_id AS project_id, s.video_url AS url
           FROM drama_segments s
           INNER JOIN drama_episodes ep ON ep.id = s.episode_id
           WHERE ep.project_id IN (${ph2}) AND s.video_url IS NOT NULL AND s.video_url <> ''
           ORDER BY ep.project_id, ep.episode_no, s.segment_no`, missing);
        for (const r of segCovers) {
          const k = Number(r.project_id);
          if (!coverMap[k]) coverMap[k] = r.url;
        }
      }

      for (const p of prog.values()) {
        // 权重：片段生成是全流程主要耗时与积分开销（60），整集合成次之（30），设定图（10）。
        // 刻意不按「项目状态」直接给 100%，避免 completed 项目里其实还有失败片段时虚高。
        const segRatio = p.segments_total ? p.segments_done / p.segments_total : 0;
        const epRatio = p.episodes_total ? p.episodes_done / p.episodes_total : 0;
        const asRatio = p.assets_total ? Math.min(1, p.assets_ready / p.assets_total) : 0;
        p.percent = Math.round(segRatio * 60 + epRatio * 30 + asRatio * 10);
      }

      return {
        projects: projects.map(p => ({
          ...p,
          cover_url: p.cover_url || coverMap[p.id] || null,
          progress: prog.get(p.id),
          next_action: this.deriveNextAction(p, prog.get(p.id)!),
        })),
        stats: this.buildBoardStats(projects, prog),
      };
    }

    return { projects: [], stats: this.buildBoardStats([], prog) };
  }

  /** 看板卡片的「下一步该干什么」——由真实聚合结果推导，不看 status 字段猜 */
  private deriveNextAction(p: DramaProject, g: {
    episodes_total: number; episodes_done: number; episodes_failed: number; videos_ready: number;
    segments_total: number; segments_done: number; segments_failed: number;
    assets_total: number; assets_ready: number;
  }): 'analyze' | 'confirm' | 'assets' | 'segments' | 'stitch' | 'watch' | 'retry' {
    if (p.status === 'failed' || g.episodes_failed > 0 || g.segments_failed > 0) {
      // 有失败项时优先引导去重跑，但已出片的仍应能先看片，所以 watch 排在前面
      if (g.videos_ready === 0) return 'retry';
    }
    if (!g.episodes_total) {
      return (p.status === 'draft' || p.status === 'outline_pending') ? 'analyze' : 'confirm';
    }
    if (g.assets_total > 0 && g.assets_ready === 0) return 'assets';
    if (g.segments_total === 0) return 'segments';
    if (g.segments_failed > 0) return 'retry';
    if (g.segments_done < g.segments_total) return 'segments';
    if (g.episodes_done < g.episodes_total) return 'stitch';
    return g.videos_ready > 0 ? 'watch' : 'stitch';
  }

  private buildBoardStats(projects: DramaProject[], prog: Map<number, any>) {
    const by_status: Record<string, number> = {};
    for (const p of projects) by_status[p.status] = (by_status[p.status] || 0) + 1;
    const sum = (k: string) => Array.from(prog.values()).reduce((a: number, g: any) => a + (g?.[k] || 0), 0);
    return {
      projects: projects.length,
      by_status,
      episodes_total: sum('episodes_total'),
      episodes_done: sum('episodes_done'),
      episodes_failed: sum('episodes_failed'),
      videos_ready: sum('videos_ready'),
      duration_total: sum('duration_total'),
      segments_total: sum('segments_total'),
      segments_done: sum('segments_done'),
      segments_running: sum('segments_running'),
      segments_failed: sum('segments_failed'),
      assets_total: sum('assets_total'),
      assets_ready: sum('assets_ready'),
      in_progress_projects: Array.from(prog.values())
        .filter((g: any) => g && (g.segments_running > 0 || g.episodes_stitching > 0)).length,
    };
  }

  async getById(userId: number, id: number) {
    const project = await this.projectRepo.findOne({ where: { id, user_id: userId } });
    if (!project) throw new NotFoundException('短剧项目不存在');
    return project;
  }

  async create(userId: number, data: Partial<DramaProject> & { style?: string }) {
    if (data.style) {
      data.target_style = data.style;
      delete (data as any).style;
    }
    const project = this.projectRepo.create({ ...data, user_id: userId });
    return this.projectRepo.save(project);
  }

  async update(userId: number, id: number, data: Partial<DramaProject>) {
    const project = await this.getById(userId, id);
    Object.assign(project, data);
    return this.projectRepo.save(project);
  }

  async delete(userId: number, id: number) {
    const project = await this.getById(userId, id);

    // 收集本地产物（/static/ 文件），删除数据后一并清理磁盘
    const localFiles: string[] = [];
    const outputDir = path.resolve(process.cwd(), 'output');
    const collectStatic = (url?: string | null) => {
      if (url && url.startsWith('/static/')) localFiles.push(url);
    };
    const episodes = await this.episodeRepo.find({ where: { project_id: id } });
    for (const ep of episodes) {
      collectStatic(ep.video_url);
      const segments = await this.segmentRepo.find({ where: { episode_id: ep.id } });
      for (const seg of segments) {
        collectStatic(seg.video_url);
        const candidates = await this.candidateRepo.find({ where: { segment_id: seg.id } });
        for (const c of candidates) collectStatic(c.video_url);
      }
      await this.segmentRepo.delete({ episode_id: ep.id });
    }
    const assets = await this.assetRepo.find({ where: { project_id: id } });
    for (const a of assets) collectStatic(a.image_url);

    await this.assetRepo.delete({ project_id: id });
    await this.episodeRepo.delete({ project_id: id });
    await this.outlineRepo.delete({ project_id: id });
    await this.projectRepo.remove(project);

    for (const url of localFiles) {
      const p = path.join(outputDir, path.basename(url));
      if (p.startsWith(outputDir)) {
        try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch { /* ignore */ }
      }
    }
    return { deleted: true };
  }

  async analyze(userId: number, projectId: number) {
    const project = await this.getById(userId, projectId);
    if (!project.outline) throw new BadRequestException('请先输入剧本大纲');

    const templates = await this.templateService.find(undefined, undefined);
    const analyzeTemplate = templates.find((t: any) => t.name === '剧本分析模板');
    if (!analyzeTemplate) throw new BadRequestException('系统未配置剧本分析模板');
    const expandTemplate = templates.find((t: any) => t.name === '剧本分段扩展模板');
    if (!expandTemplate) throw new BadRequestException('系统未配置剧本分段扩展模板');

    // Credit charge: 剧情分析 5 分/次（预扣，失败退全款）
    const analyzeCost = await this.credits.dramaAnalyzeCost();
    await this.credits.assertEnough(userId, analyzeCost, '剧情分析');

    let outline = await this.outlineRepo.findOne({ where: { project_id: projectId } });
    if (outline && outline.status === 'analyzing') {
      throw new BadRequestException('剧本正在分析中，请稍候');
    }
    if (!outline) {
      outline = this.outlineRepo.create({ project_id: projectId, outline: project.outline, status: 'analyzing' });
    } else {
      outline.outline = project.outline;
      outline.status = 'analyzing';
    }
    await this.outlineRepo.save(outline);

    try {
      // ── 阶段 1：结构分析（标题/风格/每集概述/全局资产清单）──
      const targetCount = Math.min(Math.max(project.episodes || 12, 1), 24);
      const styleName = project.target_style === 'realistic' ? '写实风格（realistic，真实拍摄质感，严禁动漫/插画/二次元词汇）' : '动漫风格（anime style，日系动画质感）';
      const projectReq = [
        project.genre ? `题材：${project.genre}` : '',
        project.target_style ? `风格：${styleName}` : '',
        `目标集数：${targetCount} 集`,
      ].filter(Boolean).join('；');
      const structurePrompt = analyzeTemplate.template
        .replace('{{outline}}', `${projectReq}\n\n剧本大纲：\n${project.outline}`)
        .replace('{{episodeCount}}', String(targetCount));

      const rawStructure = await this.aiService.chatCompletion(
        [{ role: 'user', content: structurePrompt }],
        { temperature: 0.3, maxTokens: 8192 },
      );
      if (!rawStructure || rawStructure.trim() === '') {
        throw new Error('LLM 返回了空结果，请检查 API Key 是否已配置且可用');
      }
      outline.raw_response = rawStructure;

      const structure = this.parseStructured(rawStructure);
      this.validateAnalysis(structure);
      // 用户指定的风格优先（创建项目时可选动漫/写实），未指定才用 LLM 判断
      if (project.target_style) {
        structure.style = project.target_style;
      }
      const episodes = structure.episodes || [];
      if (episodes.length > 0 && episodes.length !== (structure.episodeCount || 0)) {
        structure.episodeCount = episodes.length;
      }
      if (episodes.length < targetCount) {
        this.logger.warn(`剧本分析: 目标 ${targetCount} 集，LLM 实际输出 ${episodes.length} 集`);
      }

      // ── 阶段 2：逐批分段扩展（每批 3 集并行，避免单次输出超限）──
      const globalAssets = JSON.stringify({
        characters: (structure.assets?.characters || []).map((c: any) => ({ name: c.name, description: c.description })),
        props: (structure.assets?.props || []).map((p: any) => ({ name: p.name, description: p.description })),
        scenes: (structure.assets?.scenes || []).map((s: any) => ({ name: s.name, description: s.description })),
      });

      // 每批 3 集并行（3 并发生产已验证；GLM 并发上限问题仅在阶段 1 单发，不受影响）
      const batchSize = 3;
      for (let i = 0; i < episodes.length; i += batchSize) {
        const batch = episodes.slice(i, i + batchSize);
        const batchResults = await Promise.all(
          batch.map(async (ep: any) => {
            const expandPrompt = expandTemplate.template
              .replace('{{episodeInfo}}', JSON.stringify({
                episodeNo: ep.episodeNo, title: ep.title, summary: ep.summary, duration: ep.duration,
              }))
              .replace('{{globalAssets}}', globalAssets)
              + `\n\n画面风格要求：${styleName}（prompt 中必须体现该风格词汇）`;
            const raw = await this.aiService.chatCompletion(
              [{ role: 'user', content: expandPrompt }],
              { temperature: 0.3, maxTokens: 4096 },
            );
            if (!raw || raw.trim() === '') {
              throw new Error('LLM 返回了空结果，请检查 API Key 是否已配置且可用');
            }
            const parsed = this.parseStructured(raw);
            if (!parsed.episodeNo) parsed.episodeNo = ep.episodeNo;
            return parsed;          }),
        );
        for (const r of batchResults) {
          const ep = episodes.find((e: any) => String(e.episodeNo) === String(r.episodeNo));
          if (ep) ep.segments = r.segments || [];
        }
      }

      // 兜底：片段引用了但 assets 未定义的资产 → 自动补入（供前端展示/编辑）
      this.mergeUnknownAssetRefs(structure);

      // 兜底：prompt 应为纯英文（模板约束失效时防止中文残留进 AI 视频生成提示词）
      this.sanitizePrompts(structure);

      this.validateAnalysis(structure);

      outline.structured_result = JSON.stringify(structure);
      outline.status = 'completed';
      await this.outlineRepo.save(outline);

      project.status = 'analysis_done';
      await this.projectRepo.save(project);

      return structure;
    } catch (err: any) {
      outline.status = 'failed';
      if (outline.raw_response) {
        this.logger.error(`Analysis raw response: ${outline.raw_response.substring(0, 500)}`);
      }
      await this.outlineRepo.save(outline);
      // 分析失败 → 退全款
      await this.credits.refund(userId, analyzeCost, `drama_analyze_${projectId}`).catch(() => undefined);
      const msg = err.message.includes('JSON')
        ? `AI 返回内容无法解析为有效 JSON，请重试或检查 LLM 配置。原始返回：${(outline.raw_response || '').substring(0, 200)}`
        : err.message;
      throw new BadRequestException(`分析失败: ${msg}`);
    }
  }

  async getAnalysis(userId: number, projectId: number) {
    await this.getById(userId, projectId);
    const outline = await this.outlineRepo.findOne({ where: { project_id: projectId } });
    if (!outline) throw new NotFoundException('尚未进行分析');
    if (outline.status !== 'completed') throw new BadRequestException(`分析尚未完成（${outline.status}）`);
    return {
      raw_response: outline.raw_response,
      structured_result: JSON.parse(outline.structured_result || '{}'),
      status: outline.status,
    };
  }

  async saveAnalysis(userId: number, projectId: number, data: { structured_result: any }) {
    const project = await this.getById(userId, projectId);
    const outline = await this.outlineRepo.findOne({ where: { project_id: projectId } });
    if (!outline) throw new NotFoundException('尚未进行分析');

    outline.structured_result = JSON.stringify(data.structured_result);
    await this.outlineRepo.save(outline);
    return data.structured_result;
  }

  async confirmAnalysis(userId: number, projectId: number) {
    const project = await this.getById(userId, projectId);
    const outline = await this.outlineRepo.findOne({ where: { project_id: projectId } });
    if (!outline || !outline.structured_result) throw new BadRequestException('尚无完成的分析结果');

    const result = JSON.parse(outline.structured_result);

    project.title = result.title || project.title;
    project.genre = result.genre || project.genre;
    project.episodes = result.episodeCount || project.episodes;
    if (result.style) project.target_style = result.style;
    project.status = 'analysis_done';
    await this.projectRepo.save(project);

    await this.episodeRepo.delete({ project_id: projectId });
    const episodes = (result.episodes || []).map((ep: any, i: number) =>
      this.episodeRepo.create({
        project_id: projectId,
        episode_no: ep.episodeNo || i + 1,
        title: ep.title || `第${i + 1}集`,
        summary: ep.summary || '',
        duration: ep.duration || 60,
        style: result.style || project.target_style || 'anime',
      })
    );
    const savedEpisodes = await this.episodeRepo.save(episodes);

    for (const ep of savedEpisodes) {
      const epData = (result.episodes || []).find((e: any) => (e.episodeNo || 0) === ep.episode_no);
      if (epData?.segments) {
        const segments = epData.segments.map((seg: any) =>
          this.segmentRepo.create({
            episode_id: ep.id,
            segment_no: seg.segmentNo,
            summary: seg.summary || '',
            prompt: seg.prompt || '',
            prompt_cn: seg.prompt_cn || '',
            character_refs: JSON.stringify(seg.characters || []),
            prop_refs: JSON.stringify(seg.props || []),
            scene_refs: JSON.stringify(seg.scenes || []),
            duration: this.clampSegmentDuration(
              seg.duration ?? SEG_DURATION_TARGET_MAX,
              `分析入库 项目 ${projectId} 第 ${ep.episode_no} 集第 ${seg.segmentNo} 镜`,
            ).duration,
          })
        );
        await this.segmentRepo.save(segments);
      }
    }

    if (result.assets) {
      await this.assetRepo.delete({ project_id: projectId });
      const assets: DramaAsset[] = [];
      if (result.assets.characters) {
        for (const c of result.assets.characters) {
          assets.push(this.assetRepo.create({
            project_id: projectId, type: 'character',
            name: c.name, description: c.description, prompt: c.prompt, prompt_cn: c.prompt_cn,
          }));
        }
      }
      if (result.assets.props) {
        for (const p of result.assets.props) {
          assets.push(this.assetRepo.create({
            project_id: projectId, type: 'prop',
            name: p.name, description: p.description, prompt: p.prompt, prompt_cn: p.prompt_cn,
          }));
        }
      }
      if (result.assets.scenes) {
        for (const s of result.assets.scenes) {
          assets.push(this.assetRepo.create({
            project_id: projectId, type: 'scene',
            name: s.name, description: s.description, prompt: s.prompt, prompt_cn: s.prompt_cn,
          }));
        }
      }
      if (assets.length) await this.assetRepo.save(assets);
    }

    return { status: 'analysis_done', episodeCount: savedEpisodes.length };
  }

  /** 重新生成指定片段（编辑分析结果用）：复用分段扩展模板，喂入当前集信息保持剧情连贯，不写库由前端保存 */
  async regenerateSegment(userId: number, projectId: number, dto: { episodeNo: number; segmentNo?: number }) {
    const project = await this.getById(userId, projectId);
    const outline = await this.outlineRepo.findOne({ where: { project_id: projectId } });
    if (!outline?.structured_result) throw new BadRequestException('尚未进行分析，请先点击 AI 分析');

    const result = JSON.parse(outline.structured_result);
    const ep = (result.episodes || []).find((e: any) => String(e.episodeNo) === String(dto.episodeNo));
    if (!ep) throw new BadRequestException('分集不存在');

    const templates = await this.templateService.find(undefined, undefined);
    const expandTemplate = templates.find((t: any) => t.name === '剧本分段扩展模板');
    if (!expandTemplate) throw new BadRequestException('系统未配置剧本分段扩展模板');

    const globalAssets = JSON.stringify({
      characters: (result.assets?.characters || []).map((c: any) => ({ name: c.name, description: c.description })),
      props: (result.assets?.props || []).map((p: any) => ({ name: p.name, description: p.description })),
      scenes: (result.assets?.scenes || []).map((s: any) => ({ name: s.name, description: s.description })),
    });

    const current = (ep.segments || []).find((s: any) => String(s.segmentNo) === String(dto.segmentNo));
    const episodeInfo = {
      episodeNo: ep.episodeNo,
      title: ep.title,
      summary: ep.summary,
      duration: ep.duration,
      currentSegments: ep.segments || [],
      regenerate: current
        ? `用户对第 ${dto.segmentNo} 个片段不满意，请重新创作该片段：必须与同一集中其他片段的剧情连贯衔接，输出 1 个全新的片段（原片段剧情：${current.summary}）`
        : '本集尚未有片段，请按正常流程拆分 1-2 个片段',
    };

    const prompt = expandTemplate.template
      .replace('{{episodeInfo}}', JSON.stringify(episodeInfo))
      .replace('{{globalAssets}}', globalAssets)
      + `\n\n画面风格要求：${project.target_style === 'realistic'
        ? '写实风格（realistic，真实拍摄质感，严禁动漫/插画/二次元词汇，prompt 必须体现写实词汇）'
        : '动漫风格（anime style，日系动画质感，prompt 必须体现 anime style）'}`;

    const raw = await this.aiService.chatCompletion(
      [{ role: 'user', content: prompt }],
      { temperature: 0.7, maxTokens: 4096 },
    );
    if (!raw || raw.trim() === '') throw new BadRequestException('AI 返回了空结果，请重试');

    const parsed = this.parseStructured(raw);
    const newSeg = parsed.segments?.[0];
    if (!newSeg) throw new BadRequestException('AI 未返回有效的片段，请重试');

    newSeg.segmentNo = Number(dto.segmentNo) || current?.segmentNo || 1;
    newSeg.duration = this.clampSegmentDuration(
      newSeg.duration ?? current?.duration ?? SEG_DURATION_TARGET_MAX,
      `片段重生（项目 ${projectId} 第 ${dto.episodeNo} 集第 ${newSeg.segmentNo} 镜）`,
    ).duration;

    // 语言/资产兜底（与 analyze 一致）
    const merged: any = { episodes: [{ segments: [newSeg] }], assets: result.assets || {} };
    this.sanitizePrompts(merged);
    this.mergeUnknownAssetRefs(merged);

    const newAssets: any = {};
    for (const list of ['characters', 'props', 'scenes']) {
      const added = (merged.assets[list] || []).filter((a: any) =>
        !(result.assets?.[list] || []).some((x: any) => x.name === a.name));
      if (added.length) newAssets[list] = added;
    }
    if (!result.assets) result.assets = {};
    for (const list of ['characters', 'props', 'scenes']) {
      if (!result.assets[list]) result.assets[list] = [];
      result.assets[list] = merged.assets[list] || result.assets[list];
    }

    // 深拷贝：避免 newAssets 与 result.assets 共享引用（前端保存时相互污染）
    return { segment: newSeg, newAssets: JSON.parse(JSON.stringify(newAssets)) };
  }

  async getEpisodes(userId: number, projectId: number) {
    await this.getById(userId, projectId);
    return this.episodeRepo.find({
      where: { project_id: projectId },
      order: { episode_no: 'ASC' },
    });
  }

  /**
   * 分集看板聚合（2026-12-01，批次K-7，只读）
   *
   * 为什么需要：改造前 Episodes.tsx 先拉分集列表，再**对每一集单独请求一次**
   * `GET /episodes/:id/segments` 只为数出完成/失败片段数（12 集 = 12 次请求，典型 N+1），
   * 而且整页没有任何加载骨架与轮询，生成中回到本页必须手动刷新。
   * 本接口把集信息 + 片段分桶 + 合成状态一次给全，固定 2 条 SQL。
   *
   * 同时补上原页面**完全没渲染**的三个已有字段：stitch_status（合成状态）、
   * video_url（有没有成片）、tts_voice（当前音色）——「看不出哪集做完了」主要是它们没上屏。
   *
   * ⚠️ 兼容生产 MySQL 5.7.43：不用 CTE / 窗口函数 / utf8mb4_0900_* COLLATE；
   *    GROUP BY 带上所有非聚合列，避免 5.7 默认 ONLY_FULL_GROUP_BY 直接报错。
   */
  async getEpisodeBoard(userId: number, projectId: number) {
    const project = await this.getById(userId, projectId);
    const episodes = await this.episodeRepo.find({
      where: { project_id: projectId },
      order: { episode_no: 'ASC' },
    });
    const DONE = new Set(['completed', 'done']);
    const FAILED = new Set(['failed', 'error']);
    const RUNNING = new Set(['generating', 'running', 'processing', 'queued']);

    const seg = new Map<number, EpisodeSegmentCounts>();
    for (const e of episodes) {
      seg.set(e.id, { total: 0, done: 0, running: 0, failed: 0, pending: 0, vids: 0 });
    }
    const ids = episodes.map(e => e.id);
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      const rows: Array<{ episode_id: number; st: string; n: string; vids: string }> =
        await this.projectRepo.manager.query(
          `SELECT episode_id, status AS st,
                  COUNT(*) AS n,
                  SUM(video_url IS NOT NULL AND video_url <> '') AS vids
           FROM drama_segments
           WHERE episode_id IN (${ph})
           GROUP BY episode_id, status`, ids);
      for (const r of rows) {
        const s = seg.get(Number(r.episode_id)); if (!s) continue;
        const n = Number(r.n) || 0;
        s.total += n;
        if (DONE.has(r.st)) s.done += n;
        else if (FAILED.has(r.st)) s.failed += n;
        else if (RUNNING.has(r.st)) s.running += n;
        else s.pending += n;
        s.vids += Number(r.vids) || 0;
      }
    }

    const items = episodes.map(e => {
      const s = seg.get(e.id)!;
      // 片段生成占 90（全流程主要耗时与积分开销），整集合成收尾占 10。
      // stitch_status=completed 直接算 100，避免出现「片段全好但进度条差 10%」的观感矛盾。
      const segRatio = s.total > 0 ? s.done / s.total : 0;
      const percent = e.stitch_status === 'completed'
        ? 100
        : Math.round(segRatio * 90 + (e.stitch_status === 'stitching' ? 5 : 0));
      return { ...e, segments: s, percent };
    });

    const sum = (k: keyof EpisodeSegmentCounts) => Array.from(seg.values()).reduce((a, x) => a + (x[k] || 0), 0);
    return {
      project: {
        id: project.id, title: project.title, status: project.status,
        genre: project.genre, episodes: project.episodes,
        target_style: project.target_style, target_ratio: project.target_ratio,
        target_resolution: project.target_resolution,
      },
      episodes: items,
      stats: {
        episodes_total: episodes.length,
        episodes_done: episodes.filter(e => e.stitch_status === 'completed').length,
        episodes_stitching: episodes.filter(e => e.stitch_status === 'stitching').length,
        episodes_failed: episodes.filter(e => FAILED.has(e.stitch_status)).length,
        videos_ready: episodes.filter(e => !!e.video_url).length,
        duration_total: episodes.reduce((a, e) => a + (e.duration || 0), 0),
        segments_total: sum('total'),
        segments_done: sum('done'),
        segments_running: sum('running'),
        segments_failed: sum('failed'),
        segments_pending: sum('pending'),
      },
    };
  }

  async getEpisodeDetail(userId: number, episodeId: number) {
    const episode = await this.episodeRepo.findOne({ where: { id: episodeId } });
    if (!episode) throw new NotFoundException('分集不存在');
    const project = await this.projectRepo.findOne({ where: { id: episode.project_id, user_id: userId } });
    if (!project) throw new NotFoundException('短剧项目不存在');

    const segments = await this.segmentRepo.find({
      where: { episode_id: episodeId },
      order: { segment_no: 'ASC' },
    });
    return { episode, segments };
  }

  async updateEpisodeSettings(userId: number, episodeId: number, data: { style?: string; ratio?: string; resolution?: string; audio_lang?: string; tts_voice?: string | null }) {
    const episode = await this.episodeRepo.findOne({ where: { id: episodeId } });
    if (!episode) throw new NotFoundException('分集不存在');
    const project = await this.projectRepo.findOne({ where: { id: episode.project_id, user_id: userId } });
    if (!project) throw new NotFoundException('短剧项目不存在');
    if (data.tts_voice === '') data.tts_voice = null;
    Object.assign(episode, data);
    return this.episodeRepo.save(episode);
  }

  async getAssets(userId: number, projectId: number) {
    await this.getById(userId, projectId);
    return this.assetRepo.find({ where: { project_id: projectId } });
  }

  async updateAsset(userId: number, assetId: number, data: Partial<DramaAsset>) {
    const asset = await this.assetRepo.findOne({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('资产不存在');
    await this.getById(userId, asset.project_id);
    Object.assign(asset, data);
    return this.assetRepo.save(asset);
  }

  async addAsset(userId: number, projectId: number, data: Partial<DramaAsset>) {
    await this.getById(userId, projectId);
    if (!data.type || !data.name) throw new BadRequestException('资产类型和名称不能为空');
    if (!['character', 'prop', 'scene'].includes(data.type!)) throw new BadRequestException('类型必须为 character/prop/scene');
    const existing = await this.assetRepo.findOne({
      where: { project_id: projectId, type: data.type, name: data.name },
    });
    if (existing) throw new BadRequestException('同类型同名资产已存在，不能重复添加');
    const asset = this.assetRepo.create({ project_id: projectId, ...data });
    return this.assetRepo.save(asset);
  }

  async removeAsset(userId: number, assetId: number) {
    const asset = await this.assetRepo.findOne({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('资产不存在');
    await this.getById(userId, asset.project_id);
    await this.assetRepo.remove(asset);
    return { deleted: true };
  }

  private async downloadToLocal(url: string, prefix: string): Promise<string> {
    const outputDir = path.resolve(process.cwd(), 'output');
    if (!url.startsWith('http')) {
      if (url.startsWith('data:')) return url;
      // /static/ path → map into output dir (reject traversal)
      const staticMatch = url.match(/^\/static\/([^?]+)$/);
      if (staticMatch) {
        const local = path.resolve(outputDir, staticMatch[1]);
        if (local.startsWith(outputDir + path.sep) && fs.existsSync(local)) {
          return `/static/${staticMatch[1].replace(/\\/g, '/')}`;
        }
        return url;
      }
      // Absolute path → only reuse files that already live inside output dir
      const resolved = path.resolve(url);
      if (resolved.startsWith(outputDir + path.sep) && fs.existsSync(resolved)) {
        return `/static/${path.basename(resolved)}`;
      }
      return url;
    }
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
    const ext = path.extname(url.split('?')[0]) || '.png';
    const filename = `${prefix}_${Date.now()}${ext}`;
    const localPath = path.join(outputDir, filename);
    try {
      await downloadToFile(url, localPath, { timeoutMs: 60000 });
      return `/static/${filename}`;
    } catch {
      return url;
    }
  }

  async generateAsset(userId: number, assetId: number, width?: number, height?: number, style?: string) {
    const asset = await this.assetRepo.findOne({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('资产不存在');
    const project = await this.getById(userId, asset.project_id);
    if (!asset.prompt) throw new BadRequestException('资产没有生成提示词，请先编辑');

    // Credit charge: 资产图生成 5 分/张（预扣，失败退全款）
    const assetCost = await this.credits.dramaAssetImageCost();
    await this.credits.assertEnough(userId, assetCost, '资产图生成');

    asset.status = 'generating';
    await this.assetRepo.save(asset);

    // Auto-compute dimensions from project target ratio if not explicitly provided
    let imgW = width;
    let imgH = height;
    if (!imgW || !imgH) {
      const ratio = project.target_ratio || '9:16';
      const [rw, rh] = ratio.split(':').map(Number);
      // Base size: 720px on the shorter side
      if (rw <= rh) {
        imgW = 720;
        imgH = Math.round(720 * rh / rw);
      } else {
        imgH = 720;
        imgW = Math.round(720 * rw / rh);
      }
      // Ensure even dimensions
      if (imgW % 2 !== 0) imgW++;
      if (imgH % 2 !== 0) imgH++;
      this.logger.log(`Asset ${asset.name} auto-sized to ${imgW}x${imgH} (project ratio ${ratio})`);
    }

    try {
      const urls = await this.aiService.generateImage({
        prompt: asset.prompt,
        style: style || 'anime',
        numImages: 1,
        width: imgW,
        height: imgH,
      });
      const url = await this.downloadToLocal(urls[0], `asset_${asset.id}`);
      if (asset.image_url && !asset.image_url.startsWith('http')) {
        const oldPath = path.join(process.cwd(), 'output', path.basename(asset.image_url));
        try { if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath); } catch { /* ignore */ }
      }
      asset.image_url = url;
      asset.status = 'completed';
      await this.assetRepo.save(asset);
      return { id: asset.id, image_url: url, status: 'completed' };
    } catch (err: any) {
      asset.status = 'failed';
      await this.assetRepo.save(asset);
      // 生成失败 → 退全款
      await this.credits.refund(userId, assetCost, `drama_asset_${asset.id}`).catch(() => undefined);
      throw new BadRequestException(`资产生成失败: ${err.message}`);
    }
  }

  async planAssetPrompt(userId: number, assetId: number) {
    const asset = await this.assetRepo.findOne({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('资产不存在');
    await this.getById(userId, asset.project_id);

    const typeLabel: Record<string, string> = { character: '角色', prop: '道具', scene: '场景' };
    const typeCn = typeLabel[asset.type] || asset.type;

    const prompt = `你是一个AI绘画提示词优化专家。请优化下面这个${typeCn}资产的提示词，使其更适合用于AI图片生成。

资产名称：${asset.name}
资产类型：${typeCn}
资产描述：${asset.description || '无'}
当前提示词：${asset.prompt || '无'}
当前中文提示词：${asset.prompt_cn || '无'}

要求：
1. 优化英文 prompt，添加细节如光线、构图、质感、色彩等
2. 优化中文 prompt_cn，与英文 prompt 对应
3. 不要包含任何风格词（如 anime、realistic、动漫风格、写实风格等），风格由调用方另行控制
4. 注意人物角色需要描述外貌、服饰、表情、姿态
5. 场景需要描述环境、氛围、光线
6. 道具需要描述外观、材质、质感、光效

请严格按照以下 JSON 格式返回：
{
  "prompt": "优化后的英文提示词",
  "prompt_cn": "优化后的中文提示词"
}`;

    const raw = await this.aiService.chatCompletion([
      { role: 'user', content: prompt },
    ], { temperature: 0.3, maxTokens: 2048 });

    if (!raw || raw.trim() === '') throw new BadRequestException('AI 优化失败');

    let result: { prompt: string; prompt_cn: string };
    try {
      const cleaned = raw.replace(/```(?:json)?\s*/gi, '').trim();
      result = JSON.parse(cleaned);
    } catch {
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) {
        try { result = JSON.parse(match[0]); } catch { throw new BadRequestException(`AI 返回无法解析: ${raw.substring(0, 200)}`); }
      } else {
        throw new BadRequestException(`AI 返回无法解析: ${raw.substring(0, 200)}`);
      }
    }

    if (result.prompt) asset.prompt = result.prompt;
    if (result.prompt_cn) asset.prompt_cn = result.prompt_cn;
    await this.assetRepo.save(asset);

    return { prompt: asset.prompt, prompt_cn: asset.prompt_cn };
  }

  async translateAssetPrompt(userId: number, assetId: number, chineseText: string) {
    const asset = await this.assetRepo.findOne({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('资产不存在');
    await this.getById(userId, asset.project_id);

    const prompt = `你是一个翻译助手。请将以下中文提示词翻译成英文AI绘画提示词，只返回英文翻译结果，不要额外说明。\n\n${chineseText}`;
    const result = await this.aiService.chatCompletion([
      { role: 'user', content: prompt },
    ], { temperature: 0.3 });

    return { prompt: (result || '').trim() };
  }

  async generateAllAssets(userId: number, projectId: number) {
    await this.getById(userId, projectId);
    const assets = await this.assetRepo.find({
      where: { project_id: projectId, status: In(['pending', 'failed']) },
    });
    if (!assets.length) throw new BadRequestException('没有待生成的资产');

    const results: any[] = [];
    for (const asset of assets) {
      try {
        const result = await this.generateAsset(userId, asset.id);
        results.push(result);
      } catch (err: any) {
        results.push({ id: asset.id, status: 'failed', error: err.message });
      }
    }
    return results;
  }

  async uploadAssetImage(userId: number, assetId: number, imageUrl: string) {
    const asset = await this.assetRepo.findOne({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('资产不存在');
    await this.getById(userId, asset.project_id);
    if (!imageUrl) throw new BadRequestException('图片 URL 不能为空');
    if (!/^(data:image\/|https?:\/\/|\/static\/)/.test(imageUrl)) {
      throw new BadRequestException('图片 URL 仅允许 data URI / http(s) 外链 / 本站静态路径');
    }

    if (asset.image_url) {
      const candidates = asset.candidates ? JSON.parse(asset.candidates) : [];
      candidates.push(asset.image_url);
      asset.candidates = JSON.stringify(candidates);
    }
    asset.image_url = imageUrl;
    asset.status = 'completed';
    await this.assetRepo.save(asset);
    return { id: asset.id, image_url: imageUrl, status: 'completed' };
  }

  async importFromGlobal(userId: number, projectId: number, assetIds: number[]) {
    await this.getById(userId, projectId);
    if (!assetIds || !assetIds.length) throw new BadRequestException('请选择要导入的资产');
    // 越权修复（2026-11-23）：原先只按 id 取大资产，任何人枚举 assetId 就能把别人的素材
    // （含图片路径与提示词）导入自己的短剧项目。现限定「本人资产 + 未来的系统共享资产(user_id IS NULL)」。
    const globals = await this.globalAssetRepo.find({
      where: [{ id: In(assetIds), user_id: userId }, { id: In(assetIds), user_id: IsNull() }],
    });
    if (!globals.length) throw new NotFoundException('未找到指定的大资产');

    const created: DramaAsset[] = [];
    for (const g of globals) {
      const existing = await this.assetRepo.findOne({
        where: { project_id: projectId, type: g.type, name: g.name },
      });
      if (existing) continue;
      const asset = this.assetRepo.create({
        project_id: projectId, type: g.type, name: g.name,
        description: g.description, prompt: g.prompt,
        prompt_cn: g.prompt_cn, image_url: g.image_url,
        status: g.image_url ? 'completed' : 'pending',
      });
      created.push(await this.assetRepo.save(asset));
      await this.globalAssetRepo.update(g.id, { usage_count: () => 'usage_count + 1' });
    }
    return created;
  }

  /**
   * 人工编辑路径的时长校验（A14）：越界直接拒绝并说清原因，落在目标区间外只告警放行。
   * 对应测试项 B12——故意保存一个 20 秒片段，必须被拦下且报错可读。
   */
  private normalizeSegmentDuration(raw: unknown, where: string): number {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new BadRequestException(`片段时长必须是数字，收到的是 ${JSON.stringify(raw)}`);
    const rounded = Math.round(n);
    if (rounded < SEG_DURATION_MIN || rounded > SEG_DURATION_HARD_MAX) {
      throw new BadRequestException(
        `片段时长 ${rounded} 秒不合法：单镜头目标 ${SEG_DURATION_TARGET_MIN}~${SEG_DURATION_TARGET_MAX} 秒，`
        + `绝对上限 ${SEG_DURATION_HARD_MAX} 秒。超过 ${SEG_DURATION_HARD_MAX} 秒的镜头请拆成多个片段，`
        + `否则既烧积分又会被生成端夹断。`,
      );
    }
    if (rounded < SEG_DURATION_TARGET_MIN || rounded > SEG_DURATION_TARGET_MAX) {
      this.logger.warn(`[drama-discipline] ${where}: 时长 ${rounded}s 不在目标区间 ${SEG_DURATION_TARGET_MIN}-${SEG_DURATION_TARGET_MAX}s（未越硬上限，放行）`);
    }
    return rounded;
  }

  /** AI 产出路径的时长兜底（A14）：不拒绝整轮分析，但夹回范围内并留下告警，绝不静默 */
  private clampSegmentDuration(raw: unknown, where: string): { duration: number; warning?: string } {
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      this.logger.warn(`[drama-discipline] ${where}: AI 返回的时长不是数字（${JSON.stringify(raw)}），按 ${SEG_DURATION_TARGET_MAX}s 兜底`);
      return { duration: SEG_DURATION_TARGET_MAX, warning: 'AI 未给出有效时长，已按 5 秒兜底' };
    }
    const rounded = Math.round(n);
    const clamped = Math.min(SEG_DURATION_HARD_MAX, Math.max(SEG_DURATION_MIN, rounded));
    if (clamped !== rounded) {
      this.logger.warn(`[drama-discipline] ${where}: AI 返回 ${rounded}s 越界，已夹到 ${clamped}s（硬上限 ${SEG_DURATION_HARD_MAX}s）`);
      return { duration: clamped, warning: `AI 给的 ${rounded}s 超出 ${SEG_DURATION_HARD_MAX}s 上限，已夹到 ${clamped}s，建议拆镜` };
    }
    if (rounded < SEG_DURATION_TARGET_MIN || rounded > SEG_DURATION_TARGET_MAX) {
      this.logger.warn(`[drama-discipline] ${where}: AI 返回 ${rounded}s 不在目标区间 ${SEG_DURATION_TARGET_MIN}-${SEG_DURATION_TARGET_MAX}s`);
    }
    return { duration: rounded };
  }

  /** 打戏判定关键词（A24：命中才附加打戏强化块，避免给情绪镜头塞动作指令） */
  private static readonly FIGHT_KEYWORDS = [
    '战斗', '打斗', '打架', '攻击', '出拳', '挥拳', '挥剑', '砍', '刺', '追击', '逃窜', '爆炸', '搏斗', '厮杀',
    'fight', 'battle', 'punch', 'kick', 'sword', 'chase', 'explosion', 'combat',
  ];

  /**
   * 分镜提示词纪律附加块（A24，2026-11-04）
   * 三条模板都做成「尾部附加」而不是「LLM 重写」：零额外模型调用、零额外积分，新分镜立即生效。
   * 模板缺失或未启用（比如生产还没跑种子）时静默跳过——绝不因为少插了一条模板就打断出片。
   */
  private async buildPromptDiscipline(segment: DramaSegment): Promise<{ suffix: string; applied: string[] }> {
    const blocks: string[] = [];
    const applied: string[] = [];
    let templates: any[] = [];
    try {
      templates = (await this.templateService.find(undefined, undefined)) as any[];
    } catch {
      templates = [];
    }
    const pick = (name: string) => (templates || []).find((t: any) => t.name === name && t.status === 'active');

    const layout = pick('漫剧分镜提示词纪律');
    if (layout?.template) { blocks.push(String(layout.template).trim()); applied.push(layout.name); }

    const haystack = `${segment.prompt || ''} ${segment.prompt_cn || ''} ${segment.summary || ''} ${segment.timeline || ''}`.toLowerCase();
    const isFight = DramaService.FIGHT_KEYWORDS.some(k => haystack.includes(k.toLowerCase()));
    if (isFight) {
      const fight = pick('打戏强化附加');
      if (fight?.template) { blocks.push(String(fight.template).trim()); applied.push(fight.name); }
    }

    const transition = pick('转场衔接附加');
    if (transition?.template) { blocks.push(String(transition.template).trim()); applied.push(transition.name); }

    return { suffix: blocks.join('\n\n'), applied };
  }

  async updateSegment(userId: number, segmentId: number, data: Partial<DramaSegment>) {
    const segment = await this.segmentRepo.findOne({ where: { id: segmentId } });
    if (!segment) throw new NotFoundException('片段不存在');
    const episode = await this.episodeRepo.findOne({ where: { id: segment.episode_id } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);

    // 白名单落库：status / video_url / episode_id / id 等一律忽略（见 SEGMENT_EDITABLE_FIELDS 注释）
    const patch: Record<string, unknown> = {};
    for (const key of SEGMENT_EDITABLE_FIELDS) {
      if ((data as Record<string, unknown>)[key] !== undefined) patch[key] = (data as Record<string, unknown>)[key];
    }
    const ignored = Object.keys(data).filter(k => !(SEGMENT_EDITABLE_FIELDS as readonly string[]).includes(k));
    if (ignored.length) this.logger.warn(`[drama-discipline] updateSegment 片段 ${segmentId} 忽略不可编辑字段: ${ignored.join(', ')}`);

    if (patch.duration !== undefined) {
      patch.duration = this.normalizeSegmentDuration(patch.duration, `片段 ${segmentId} 手工编辑`);
    }
    Object.assign(segment, patch);
    return this.segmentRepo.save(segment);
  }

  async getEpisodeSegments(userId: number, episodeId: number) {
    const episode = await this.episodeRepo.findOne({ where: { id: episodeId } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);
    return this.segmentRepo.find({ where: { episode_id: episodeId }, order: { segment_no: 'ASC' } });
  }

  /** 片段候选列表（含质检标记），候选 0 无记录时返回空数组 */
  async listSegmentCandidates(userId: number, segmentId: number) {
    const segment = await this.segmentRepo.findOne({ where: { id: segmentId } });
    if (!segment) throw new NotFoundException('片段不存在');
    const episode = await this.episodeRepo.findOne({ where: { id: segment.episode_id } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);
    const rows = await this.candidateRepo.find({ where: { segment_id: segmentId }, order: { candidate_index: 'ASC' } });
    const mainUrl = segment.video_url;
    return rows.map(r => ({
      id: r.id,
      candidate_index: r.candidate_index,
      video_url: r.video_url,
      status: r.status,
      quality: r.quality,
      quality_report: r.quality_report ? JSON.parse(r.quality_report) : null,
      is_accepted: !!r.is_accepted,
      is_main: !!r.video_url && !!mainUrl && r.video_url === mainUrl,
      error_msg: r.error_msg,
    }));
  }

  /** 采纳候选：置 is_accepted=true（其余候选取消采纳），回写 segment.video_url */
  async acceptSegmentCandidate(userId: number, candidateId: number) {
    const cand = await this.candidateRepo.findOne({ where: { id: candidateId } });
    if (!cand) throw new NotFoundException('候选不存在');
    const segment = await this.segmentRepo.findOne({ where: { id: cand.segment_id } });
    if (!segment) throw new NotFoundException('片段不存在');
    const episode = await this.episodeRepo.findOne({ where: { id: segment.episode_id } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);
    if (!cand.video_url) throw new BadRequestException('该候选没有视频文件');

    await this.candidateRepo.update({ segment_id: cand.segment_id }, { is_accepted: false });
    cand.is_accepted = true;
    await this.candidateRepo.save(cand);

    segment.video_url = cand.video_url;
    await this.segmentRepo.save(segment);
    this.logger.log(`片段 ${cand.segment_id} 采纳候选 ${cand.id}（idx=${cand.candidate_index}）→ ${cand.video_url}`);
    return { accepted: true, video_url: cand.video_url };
  }

  /** 删除候选记录（文件保留，由 cleanup 兜底清理；已采纳候选禁止删除，防止主视频 404） */
  async deleteSegmentCandidate(userId: number, candidateId: number) {
    const cand = await this.candidateRepo.findOne({ where: { id: candidateId } });
    if (!cand) throw new NotFoundException('候选不存在');
    const segment = await this.segmentRepo.findOne({ where: { id: cand.segment_id } });
    if (!segment) throw new NotFoundException('片段不存在');
    const episode = await this.episodeRepo.findOne({ where: { id: segment.episode_id } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);
    if (cand.is_accepted) throw new BadRequestException('已采纳的候选不能删除，请先采纳其他候选');
    await this.candidateRepo.delete({ id: candidateId });
    return { deleted: true };
  }

  /** 提交片段生成任务（candidateCount=候选数 1~3，默认 1） */
  async generateSegment(userId: number, segmentId: number, candidateCount = 1) {
    const count = Math.max(1, Math.min(3, Math.floor(candidateCount || 1)));
    const segment = await this.segmentRepo.findOne({ where: { id: segmentId } });
    if (!segment) throw new NotFoundException('片段不存在');
    const episode = await this.episodeRepo.findOne({ where: { id: segment.episode_id } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);
    if (!segment.prompt) throw new BadRequestException('片段没有提示词，请先编辑');
    const segCost = await this.credits.dramaSegmentCost(episode.resolution);
    const totalCost = segCost * count;
    await this.credits.assertSufficient(userId, totalCost, '片段生成');
    const job = await this.segmentQueue.add('generate', { userId, segmentId, candidateCount: count });
    return { jobId: job.id, segmentId, status: 'queued', candidateCount: count };
  }

  async getSegmentStatus(userId: number, segmentId: number) {
    const segment = await this.segmentRepo.findOne({ where: { id: segmentId } });
    if (!segment) throw new NotFoundException('片段不存在');
    const episode = await this.episodeRepo.findOne({ where: { id: segment.episode_id } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);
    return {
      id: segment.id,
      status: segment.status,
      video_url: segment.video_url,
      progress_message: segment.progress_message,
      progress_percent: segment.progress_percent,
    };
  }

  private async updateSegmentProgress(segmentId: number, message: string, percent: number) {
    await this.segmentRepo.update(segmentId, { progress_message: message, progress_percent: percent });
  }

  /** 片段生成执行（队列 worker 调用）：candidateCount 个候选，逐个容错，全部失败才退款 */
  async executeSegmentGeneration(userId: number, segmentId: number, candidateCount = 1) {
    // 防重复生成：同一片段已在生成中（连点/队列重试）直接拒绝，避免双倍扣费与重复产物
    if (this.runningSegments.has(segmentId)) {
      throw new BadRequestException('该片段正在生成中，请稍候');
    }
    const count = Math.max(1, Math.min(3, Math.floor(candidateCount || 1)));
    const segment = await this.segmentRepo.findOne({ where: { id: segmentId } });
    if (!segment) throw new NotFoundException('片段不存在');
    const episode = await this.episodeRepo.findOne({ where: { id: segment.episode_id } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);
    if (!segment.prompt) throw new BadRequestException('片段没有提示词，请先编辑');
    if (segment.status === 'generating') {
      throw new BadRequestException('该片段正在生成中，请稍候');
    }
    this.runningSegments.add(segmentId);

    // Credit charge: 片段生成固定价（480p=120/720p=240/1080p=360）× 候选数（预扣，失败退全款）
    const segCost = await this.credits.dramaSegmentCost(episode.resolution);
    const totalCost = segCost * count;
    await this.credits.assertEnough(userId, totalCost, '片段生成');
    this.logger.log(`[credits] 片段 ${segmentId} 预扣 ${totalCost} 积分（候选数 ${count} × ${segCost}，分辨率 ${episode.resolution || '720p'}）`);

    segment.status = 'generating';
    await this.segmentRepo.save(segment);

    // 重新生成 = 推倒重来：清空该片段的全部旧候选行（防 N 变小后旧候选残留混淆；
    // 旧候选文件由 cleanup 引用保护+孤儿清理兜底）
    const oldMainVideo = segment.video_url;
    try {
      const oldRows = await this.candidateRepo.find({ where: { segment_id: segmentId } });
      if (oldRows.length > 0) {
        await this.candidateRepo.delete({ segment_id: segmentId });
        this.logger.log(`片段 ${segmentId} 清空 ${oldRows.length} 条旧候选记录，开始新一轮生成`);
      }
    } catch (cleanErr: any) {
      this.logger.warn(`清空旧候选失败（继续生成）: ${cleanErr.message}`);
    }

    const candidates: any[] = [];
    let sharedTts: { audioPath: string; ttsText: string } | null = null;
    let mainVideoUrl = '';
    let successCount = 0;

    try {
      for (let i = 0; i < count; i++) {
        try {
          const cand = await this.generateOneCandidate(segment, episode, i, count, sharedTts);
          if (cand && cand.video_url) {
            candidates.push({ candidate_index: i, video_url: cand.video_url, status: 'completed' });
            if (!mainVideoUrl) mainVideoUrl = cand.video_url;
            successCount++;
          } else {
            candidates.push({ candidate_index: i, status: 'failed' });
          }
          // 首个成功候选生成的 TTS 音频给后续候选复用（同文本同音色 → 音频相同）
          if (cand?.audio_path && !sharedTts) {
            sharedTts = { audioPath: cand.audio_path, ttsText: cand.tts_text || '' };
          }
        } catch (candErr: any) {
          this.logger.warn(`[候选] 片段 ${segmentId} 候选 ${i + 1}/${count} 生成失败: ${candErr.message}`);
          try {
            // 失败候选也走 find-or-update（重新生成时不得产生重复行）
            let row = await this.candidateRepo.findOne({ where: { segment_id: segmentId, candidate_index: i } });
            if (!row) row = this.candidateRepo.create({ segment_id: segmentId, candidate_index: i });
            row.status = 'failed';
            row.error_msg = (candErr.message || '').slice(0, 1000);
            await this.candidateRepo.save(row);
          } catch { /* ignore */ }
          candidates.push({ candidate_index: i, status: 'failed', error: candErr.message });
        }
      }

      if (successCount === 0) throw new Error('所有候选均生成失败');

      segment.video_url = mainVideoUrl;
      segment.progress_message = '视频已生成';
      segment.progress_percent = 100;
      segment.status = 'completed';
      await this.segmentRepo.save(segment);

      // 清理旧的片段主视频（非任何候选文件）
      if (oldMainVideo && oldMainVideo.startsWith('/static/')) {
        const isCandidateFile = candidates.some(c => c.video_url === oldMainVideo);
        if (!isCandidateFile) {
          const oldPath = path.join(process.cwd(), 'output', path.basename(oldMainVideo));
          try { if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath); } catch { /* ignore */ }
        }
      }

      this.runningSegments.delete(segmentId);
      return { id: segment.id, video_url: mainVideoUrl, status: 'completed', candidates };
    } catch (err: any) {
      this.runningSegments.delete(segmentId);
      segment.status = 'failed';
      const errMsg = (err.message || '未知错误').slice(0, 500);
      segment.progress_message = errMsg;
      await this.segmentRepo.save(segment);
      // 片段生成失败 → 退全款（含候选数倍扣费）
      const refundKey = `drama_seg_${segmentId}_${Date.now()}`;
      await this.credits.refund(userId, totalCost, refundKey).catch(() => undefined);
      this.logger.log(`[credits] 片段 ${segmentId} 生成失败，已退还 ${totalCost} 积分（key=${refundKey}）`);
      throw new BadRequestException(`片段生成失败: ${errMsg}`);
    }
  }

  /**
   * 生成单个候选视频（含可选质检），结果写入 drama_segment_candidates 表。
   * 多候选时 TTS 音频复用（sharedTts：首个候选生成后缓存，后续候选直接复用）。
   */
  private async generateOneCandidate(
    segment: DramaSegment,
    episode: DramaEpisode,
    candidateIndex: number,
    candidateCount: number,
    sharedTts?: { audioPath: string; ttsText: string } | null,
  ): Promise<{ candidate_index: number; video_url: string; status: string; audio_path?: string; tts_text?: string }> {
    const label = `候选 ${candidateIndex + 1}/${candidateCount}`;
    const progress = (msg: string, pct: number) => this.updateSegmentProgress(segment.id, `[${label}] ${msg}`, pct);
    const epStyle = episode.style || 'anime';
    const epRatio = episode.ratio || '9:16';
    const epResolution = episode.resolution || '720p';
    const qualityCheckEnabled = await this.isQualityCheckEnabled();

    try {
      await progress('正在解析资产引用...', 5);

      // Parse asset references
      let charNames: string[] = JSON.parse(segment.character_refs || '[]');
      let propNames: string[] = JSON.parse(segment.prop_refs || '[]');
      let sceneNames: string[] = JSON.parse(segment.scene_refs || '[]');

      // Auto-detect from prompt when no explicit refs are set
      if (charNames.length === 0 && propNames.length === 0 && sceneNames.length === 0) {
        const allAssets = await this.assetRepo.find({ where: { project_id: episode.project_id }, select: ['name', 'type'] });
        const promptText = segment.prompt || '';
        charNames = allAssets.filter(a => a.type === 'character' && promptText.includes(a.name)).map(a => a.name);
        sceneNames = allAssets.filter(a => a.type === 'scene' && promptText.includes(a.name)).map(a => a.name);
        propNames = allAssets.filter(a => a.type === 'prop' && promptText.includes(a.name)).map(a => a.name);
        if (charNames.length || sceneNames.length || propNames.length) {
          this.logger.log(`Auto-detected from prompt — ${charNames.length} chars, ${sceneNames.length} scenes, ${propNames.length} props`);
        }
      }

      const allNames = [...charNames, ...propNames, ...sceneNames];

      // Find matching assets
      const assets = allNames.length
        ? await this.assetRepo.find({ where: { project_id: episode.project_id, name: In(allNames) } })
        : [];

      await progress('正在获取资产图片...', 15);

      // Auto-generate missing assets, collect media array
      const media: Array<{ type: string; url: string }> = [];
      const missingAssets: string[] = [];
      for (const name of [...sceneNames, ...charNames, ...propNames]) {
        let asset = assets.find(a => a.name === name);
        if (!asset) {
          missingAssets.push(name);
          this.logger.warn(`Asset not found in project: ${name} — will use name in prompt only`);
          continue;
        }

        if (!asset.image_url) {
          // Generate missing asset image on the fly
          const imgPrompt = asset.description
            ? `${asset.name}：${asset.description}`
            : `image of ${asset.name}`;
          try {
            this.logger.log(`Auto-generating missing asset image: ${asset.name}`);
            const [rw, rh] = epRatio.split(':').map(Number);
            const imgW = rw <= rh ? 720 : Math.round(720 * rw / rh);
            const imgH = rw <= rh ? Math.round(720 * rh / rw) : 720;
            const images = await this.aiService.generateImage({
              prompt: imgPrompt,
              width: imgW, height: imgH,
              numImages: 1,
              style: epStyle,
            });
            if (images.length > 0) {
              asset.image_url = await this.downloadToLocal(images[0], `asset_${asset.id}`);
              await this.assetRepo.save(asset);
              this.logger.log(`Asset image saved: ${asset.name} → ${asset.image_url}`);
            }
          } catch (imgErr: any) {
            this.logger.warn(`Asset image generation failed for ${asset.name}: ${imgErr.message}`);
          }
        }

        if (asset.image_url) {
          media.push({ type: 'reference_image', url: asset.image_url });
        }
      }

      if (missingAssets.length > 0) {
        this.logger.warn(`Missing assets (${missingAssets.length}): ${missingAssets.join(', ')} — using prompt-only mode for these`);
      }
      this.logger.log(`Media array ready: ${media.length} images from ${sceneNames.length + charNames.length + propNames.length} refs`);

      await progress('资产图片获取完成，正在构建提示词...', 25);

      // Build enhanced prompt with asset context
      const assetContext: string[] = [];
      for (const name of charNames) {
        const a = assets.find(ass => ass.name === name);
        if (a) {
          assetContext.push(`角色「${a.name}」：${a.description || ''}`);
        } else {
          assetContext.push(`角色「${name}」`);
        }
      }
      for (const name of sceneNames) {
        const a = assets.find(ass => ass.name === name);
        if (a) {
          assetContext.push(`场景「${a.name}」：${a.description || ''}`);
        } else {
          assetContext.push(`场景「${name}」`);
        }
      }
      for (const name of propNames) {
        const a = assets.find(ass => ass.name === name);
        if (a) {
          assetContext.push(`物品「${a.name}」：${a.description || ''}`);
        } else {
          assetContext.push(`物品「${name}」`);
        }
      }

      let enhancedPrompt = assetContext.length
        ? `${assetContext.join('；')}。情节：${segment.prompt}`
        : segment.prompt;
      if (segment.timeline) {
        enhancedPrompt += `\n\n时间轴：${segment.timeline}`;
      }

      // A24：尾部附加分镜提示词纪律（站位/景别 + 命中时的打戏强化 + 转场衔接）
      const discipline = await this.buildPromptDiscipline(segment);
      if (discipline.suffix) {
        enhancedPrompt += `\n\n${discipline.suffix}`;
        this.logger.log(`[drama-discipline] 片段 ${segment.id} 已附加提示词纪律：${discipline.applied.join(' / ')}（+${discipline.suffix.length} 字）`);
      }

      // 调试日志：显示增强提示词和媒体信息
      this.logger.log(`[DEBUG] Segment ${segment.id} enhancedPrompt (first 300): ${enhancedPrompt.slice(0, 300)}`);
      this.logger.log(`[DEBUG] Segment ${segment.id} media count: ${media.length}, refs: chars=${charNames.length}(${charNames.join(',')}), scenes=${sceneNames.length}(${sceneNames.join(',')}), props=${propNames.length}(${propNames.join(',')})`);
      if (media.length > 0) {
        this.logger.log(`[DEBUG] Segment ${segment.id} first media url: ${media[0].url?.slice(0, 80)}...`);
      }

      await progress('正在获取可用模型...', 35);

      // Auto-select model: R2V for multi-image, I2V for single, T2V as fallback
      const vidOptions: any = {
        prompt: enhancedPrompt,
        duration: segment.duration || 5,
        resolution: epResolution,
        ratio: epRatio,
        style: epStyle,
      };
      if (media.length > 0) {
        vidOptions.media = media;
        // Don't force a specific model — let the priority chain in generateVideoWithTongyi
        // handle model selection based on media count and token availability
      }

      await progress('正在生成视频（调用AI模型）...', 45);
      const remoteUrl = await this.aiService.generateVideo(vidOptions, enhancedPrompt);

      await progress('视频生成成功，正在下载...', 70);
      let videoUrl = await this.downloadToLocal(remoteUrl, `seg_${segment.id}`);

      await progress('正在校正画面比例...', 73);
      // FFmpeg ratio correction as fallback — ensures output matches target ratio
      // even if the I2V model locks to the reference image aspect ratio
      try {
        const localVideoPath = videoUrl.startsWith('/static/')
          ? path.join(process.cwd(), 'output', path.basename(videoUrl))
          : videoUrl;
        const fittedPath = await this.ffmpeg.fitVideoToRatio(localVideoPath, epRatio);
        if (fittedPath !== localVideoPath) {
          const fittedBasename = path.basename(fittedPath);
          videoUrl = `/static/${fittedBasename}`;
          // Clean up original file
          try { fs.unlinkSync(localVideoPath); } catch { /* ignore */ }
          this.logger.log(`Segment ${segment.id} ratio corrected to ${epRatio}`);
        }
      } catch (ratioErr: any) {
        this.logger.warn(`Ratio correction failed for segment ${segment.id}: ${ratioErr.message} — using original`);
      }

      await progress('视频下载完成', 75);

      // TTS audio: if audio_lang is set, generate narration and merge (多候选共享音频)
      let audioPath = sharedTts?.audioPath || '';
      let ttsText = sharedTts?.ttsText || '';
      if (episode.audio_lang) {
        try {
          let audioLang = episode.audio_lang;
          // Legacy 'none' → zh
          if (audioLang === 'none') audioLang = 'zh';
          if (!sharedTts) {
            // Pick text matching the target language
            if (audioLang === 'zh' || audioLang === 'ja') {
              ttsText = segment.prompt_cn || segment.summary || segment.prompt || '';
            } else {
              ttsText = segment.prompt || segment.summary || segment.prompt_cn || '';
            }
          }
          if (ttsText) {
            await progress('正在生成配音...', 78);
            // Translate the narration into the selected language so the
            // spoken dialogue actually matches the chosen audio_lang
            if (!sharedTts && (audioLang === 'en' || audioLang === 'ja')) {
              try {
                const langName = audioLang === 'en' ? 'English' : 'Japanese';
                const translated = await this.aiService.chatCompletion([
                  { role: 'system', content: `You are a professional translator. Translate the dialogue below into ${langName}. Keep the tone natural for anime dubbing, keep character names and proper nouns as-is. Output ONLY the translated text, no quotes, no explanation.` },
                  { role: 'user', content: ttsText.slice(0, 400) },
                ], { temperature: 0.3, maxTokens: 600 });
                const cleaned = (translated || '').trim().replace(/^["'“”]+|["'“”]+$/g, '');
                if (cleaned) {
                  this.logger.log(`Segment ${segment.id} TTS translated to ${audioLang}: ${cleaned.slice(0, 60)}...`);
                  ttsText = cleaned;
                }
              } catch (transErr: any) {
                this.logger.warn(`TTS translation to ${audioLang} failed (using source text): ${transErr.message}`);
              }
            }
            if (!audioPath || !fs.existsSync(audioPath)) {
              const voiceMap: Record<string, string> = { zh: 'xingyu', en: 'alloy', ja: 'nova' };
              const voice = (episode as any).tts_voice || voiceMap[audioLang] || 'alloy';
              const audioBuf = await this.aiService.generateTTS({
                text: ttsText.slice(0, 500),
                voice,
                speed: 1.0,
              });
              if (audioBuf && audioBuf.byteLength > 0) {
                audioPath = path.join(process.cwd(), 'output', `tts_${segment.id}_${Date.now()}.mp3`);
                fs.writeFileSync(audioPath, Buffer.from(audioBuf));
              }
            }
            if (audioPath && fs.existsSync(audioPath)) {
              await progress('配音生成完成，正在合成音视频...', 85);
              const mergedPath = await this.ffmpeg.compositeVideoWithAudio(
                videoUrl.startsWith('/static/')
                  ? path.join(process.cwd(), 'output', path.basename(videoUrl))
                  : videoUrl,
                audioPath,
                segment.duration || 5,
                path.join(process.cwd(), 'output', `seg_${segment.id}_audio_${Date.now()}.mp4`),
              );
              // Replace videoUrl with the audio-merged version
              const mergedBasename = path.basename(mergedPath);
              if (mergedBasename.startsWith('seg_')) {
                try {
                  fs.unlinkSync(videoUrl.startsWith('/static/')
                    ? path.join(process.cwd(), 'output', path.basename(videoUrl))
                    : videoUrl);
                } catch { /* ignore */ }
                const fullPath = path.isAbsolute(mergedPath) ? mergedPath : path.join(process.cwd(), 'output', mergedPath);
                if (fs.existsSync(fullPath)) {
                  videoUrl = `/static/${mergedBasename}`;
                }
              }
            }
          }
        } catch (ttsErr: any) {
          this.logger.warn(`TTS audio generation failed: ${ttsErr.message} — continuing without audio`);
        }
      }

      // 视觉质检（可配置开关 quality_check_enabled，失败不阻断生成）
      if (qualityCheckEnabled) {
        const finalPath = videoUrl.startsWith('/static/')
          ? path.join(process.cwd(), 'output', path.basename(videoUrl))
          : videoUrl;
        await this.saveCandidate(segment.id, candidateIndex, videoUrl, 'completed', null, null);
        await this.qualityCheckSegment(segment.id, candidateIndex, finalPath, media);
      } else {
        await this.saveCandidate(segment.id, candidateIndex, videoUrl, 'completed', null, null);
      }

      return { candidate_index: candidateIndex, video_url: videoUrl, status: 'completed', audio_path: audioPath || undefined, tts_text: ttsText || undefined };
    } catch (err) {
      throw err;
    }
  }

  /** 质检开关（system_configs.quality_check_enabled，未配置默认开启） */
  private async isQualityCheckEnabled(): Promise<boolean> {
    try {
      const v = await this.aiService.getConfig('quality_check_enabled');
      if (!v) return true;
      return v === '1' || v.toLowerCase() === 'true';
    } catch {
      return true;
    }
  }

  /** 片段质检：抽 3 帧 → qwen3-vl-flash → 结果写入候选表（失败标记 unknown，不阻断生成） */
  private async qualityCheckSegment(segmentId: number, candidateIndex: number, videoPath: string, media: Array<{ type: string; url: string }>) {
    try {
      const frames = await this.ffmpeg.extractFramesAt(videoPath, await this.pickCheckTimes(videoPath));
      if (frames.length === 0) {
        this.logger.warn(`[质检] 片段 ${segmentId} 候选 ${candidateIndex} 抽帧失败，标记 unknown`);
        await this.saveCandidate(segmentId, candidateIndex, null, 'completed', 'unknown', null);
        return;
      }
      const strictnessRaw = await this.aiService.getConfig('quality_check_strictness');
      const strictness = strictnessRaw === 'strict' || strictnessRaw === 'loose' ? strictnessRaw : 'normal';
      const refImage = media.length > 0 ? media[0].url : undefined;
      const result = await this.aiService.visualCheck(frames, { referenceImage: refImage, strictness: strictness as any });
      await this.saveCandidate(segmentId, candidateIndex, null, 'completed', result.pass, JSON.stringify({ issues: result.issues, consistency: result.consistency }));
      for (const f of frames) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
    } catch (qcErr: any) {
      this.logger.warn(`[质检] 片段 ${segmentId} 候选 ${candidateIndex} 质检异常（标记 unknown，不阻断）: ${qcErr.message}`);
      await this.saveCandidate(segmentId, candidateIndex, null, 'completed', 'unknown', null);
    }
  }

  /** 按视频时长均匀取质检抽帧时间点（≤6s 取 3 帧，更长取 10%/50%/90%） */
  private async pickCheckTimes(videoPath: string): Promise<number[]> {
    try {
      const info = await this.ffmpeg.getVideoInfo(videoPath);
      const dur = info.duration || 5;
      if (dur <= 3) return [1];
      if (dur <= 6) return [1, dur / 2, Math.max(dur - 1, 0.5)].map(t => Number(t.toFixed(2)));
      return [dur * 0.1, dur * 0.5, Math.max(dur * 0.9, dur - 1.5)].map(t => Number(t.toFixed(2)));
    } catch {
      return [1, 3, 5];
    }
  }

  /** 写候选表（存在则更新，不存在则新建；videoUrl/quality 为空不覆盖已有值） */
  private async saveCandidate(segmentId: number, candidateIndex: number, videoUrl: string | null, status: string, quality: string | null, qualityReport: string | null) {
    try {
      let row = await this.candidateRepo.findOne({ where: { segment_id: segmentId, candidate_index: candidateIndex } });
      if (!row) {
        row = this.candidateRepo.create({ segment_id: segmentId, candidate_index: candidateIndex });
      }
      row.status = status;
      if (videoUrl) row.video_url = videoUrl;
      if (quality) row.quality = quality;
      if (qualityReport) row.quality_report = qualityReport;
      await this.candidateRepo.save(row);
    } catch (err: any) {
      this.logger.warn(`[候选表] 写入失败 segment=${segmentId} idx=${candidateIndex}: ${err.message}`);
    }
  }


  async generateEpisodeSegments(userId: number, episodeId: number) {
    const episode = await this.episodeRepo.findOne({ where: { id: episodeId } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);
    const segments = await this.segmentRepo.find({
      where: { episode_id: episodeId, status: In(['pending', 'failed']) },
      order: { segment_no: 'ASC' },
    });
    if (!segments.length) throw new BadRequestException('没有待生成的片段');

    const results: any[] = [];
    for (const seg of segments) {
      try {
        const result = await this.generateSegment(userId, seg.id);
        results.push(result);
      } catch (err: any) {
        results.push({ id: seg.id, status: 'failed', error: err.message });
      }
    }
    return results;
  }

  async planSegmentDuration(userId: number, segmentId: number) {
    const segment = await this.segmentRepo.findOne({ where: { id: segmentId } });
    if (!segment) throw new NotFoundException('片段不存在');
    const episode = await this.episodeRepo.findOne({ where: { id: segment.episode_id } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);

    const chars = JSON.parse(segment.character_refs || '[]');
    const props = JSON.parse(segment.prop_refs || '[]');
    const scenes = JSON.parse(segment.scene_refs || '[]');

    const prompt = `你是一个短剧分镜规划专家。请分析下面这个片段的剧情内容，判断它需要多少秒的视频时长（3~15秒之间），并给出一个时间轴结构。

片段摘要：${segment.summary || '无'}
片段描述：${segment.prompt_cn || segment.prompt || '无'}
涉及角色：${chars.join(', ') || '无'}
涉及道具：${props.join(', ') || '无'}
涉及场景：${scenes.join(', ') || '无'}

请严格按照以下 JSON 格式返回（不要返回其他内容）：
{
  "duration": 数字,  // 整数秒。目标 4~5 秒（单镜头纪律），绝对不超过 15 秒；超过 15 秒的内容请只规划其中一镜
  "timeline": "时间轴描述，例如：1~2秒：角色A推门进入城堡大厅；3~4秒：守卫转头举起长矛；5秒：角色A停步、眼神收紧"
}`;

    const raw = await this.aiService.chatCompletion([
      { role: 'user', content: prompt },
    ], { temperature: 0.2, maxTokens: 2048 });

    if (!raw || raw.trim() === '') throw new BadRequestException('AI 规划失败，返回为空');

    let result: { duration: number; timeline: string };
    try {
      const cleaned = raw.replace(/```(?:json)?\s*/gi, '').trim();
      result = JSON.parse(cleaned);
    } catch {
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) {
        try { result = JSON.parse(match[0]); } catch { throw new BadRequestException(`AI 返回无法解析: ${raw.substring(0, 200)}`); }
      } else {
        throw new BadRequestException(`AI 返回无法解析: ${raw.substring(0, 200)}`);
      }
    }

    const clamped = this.clampSegmentDuration(result.duration, `片段 ${segment.id} 智能规划`);
    const duration = clamped.duration;
    const timeline = result.timeline || '';

    segment.duration = duration;
    if (timeline) {
      segment.timeline = timeline;
    }
    await this.segmentRepo.save(segment);

    return { duration, timeline, ...(clamped.warning ? { warning: clamped.warning } : {}) };
  }

  async stitchEpisode(userId: number, episodeId: number) {
    const episode = await this.episodeRepo.findOne({ where: { id: episodeId } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);

    const segments = await this.segmentRepo.find({
      where: { episode_id: episodeId, status: 'completed' },
      order: { segment_no: 'ASC' },
    });
    if (segments.length < 2) throw new BadRequestException('至少需要 2 个已完成片段才能合成');

    // Submit to queue and return immediately
    const job = await this.segmentQueue.add('stitch', { userId, episodeId });
    return { jobId: job.id, episodeId, status: 'queued' };
  }

  async executeStitch(userId: number, episodeId: number) {
    const episode = await this.episodeRepo.findOne({ where: { id: episodeId } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);
    if (episode.stitch_status === 'stitching') {
      throw new BadRequestException('该分集正在合成中，请稍候');
    }

    episode.stitch_status = 'stitching';
    await this.episodeRepo.save(episode);

    const segments = await this.segmentRepo.find({
      where: { episode_id: episodeId, status: 'completed' },
      order: { segment_no: 'ASC' },
    });

    const outputDir = path.resolve(process.cwd(), 'output');
    const clips: Array<{ path: string }> = [];

    try {
      const updateStitchProgress = async (message: string, percent: number) => {
        await this.episodeRepo.update(episodeId, { stitch_progress_message: message, stitch_progress_percent: percent });
      };

      await updateStitchProgress('正在收集片段视频...', 10);

      // Collect all segment video files (local paths or remote URLs)
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!seg.video_url) throw new BadRequestException(`片段 ${seg.segment_no} 没有视频文件`);

        let localPath = seg.video_url;
        // If it's a remote HTTP URL, download it first
        if (seg.video_url.startsWith('http://') || seg.video_url.startsWith('https://')) {
          await updateStitchProgress(`正在下载片段 ${i + 1}/${segments.length}...`, 15 + Math.round((i / segments.length) * 30));
          const ext = path.extname(new URL(seg.video_url).pathname) || '.mp4';
          const dlPath = path.join(outputDir, `tmp_${episodeId}_${seg.segment_no}_${Date.now()}${ext}`);
          const resp = await axios.get(seg.video_url, { responseType: 'stream', timeout: 60000 });
          const writer = fs.createWriteStream(dlPath);
          await new Promise<void>((resolve, reject) => {
            resp.data.pipe(writer);
            writer.on('finish', resolve);
            writer.on('error', reject);
          });
          localPath = dlPath;
        }

        // /static/ 是 URL 前缀，转回真实磁盘路径
        if (localPath.startsWith('/static/')) {
          localPath = path.join(outputDir, path.basename(localPath));
        }
        if (!fs.existsSync(localPath)) {
          this.logger.warn(`片段 ${seg.segment_no} 视频文件缺失`);
          throw new BadRequestException(`片段 ${seg.segment_no} 的视频文件不存在，请返回重新生成该片段后再合成`);
        }
        clips.push({ path: localPath });
      }

      await updateStitchProgress('片段下载完成，正在拼接视频...', 50);

      // Merge via FFmpeg
      const mergedPath = await this.ffmpeg.mergeVideos(clips);

      await updateStitchProgress('视频拼接成功，正在保存成片...', 80);

      // Save result to episode
      const filename = path.basename(mergedPath);
      const webUrl = `/static/${filename}`;
      episode.video_url = webUrl;
      episode.stitch_status = 'completed';
      episode.stitch_progress_message = '本集成片已完成';
      episode.stitch_progress_percent = 100;
      await this.episodeRepo.save(episode);

      return { id: episode.id, video_url: webUrl, status: 'completed' };
    } catch (err: any) {
      episode.stitch_status = 'failed';
      episode.stitch_progress_message = err.message;
      await this.episodeRepo.save(episode);
      throw new BadRequestException(`本集合成失败: ${err.message}`);
    } finally {
      // Clean up any downloaded temp files (not original segment videos)
      for (const clip of clips) {
        const p = clip.path;
        // Only delete temp downloads (tmp_ prefix), NOT original segment videos (seg_ prefix)
        if (p.startsWith(outputDir) && path.basename(p).startsWith('tmp_')) {
          try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch { /* ignore */ }
        }
      }
    }
  }

  async getEpisodeStitchStatus(userId: number, episodeId: number) {
    const episode = await this.episodeRepo.findOne({ where: { id: episodeId } });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.getById(userId, episode.project_id);
    return {
      stitch_status: episode.stitch_status,
      stitch_progress_message: episode.stitch_progress_message,
      stitch_progress_percent: episode.stitch_progress_percent,
      video_url: episode.video_url,
    };
  }

  /** 字符串感知提取根 JSON 对象（跳过字符串内的大括号）；未闭合（被截断）时返回全部文本 */
  private extractRootObject(text: string): string {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return text.slice(0, i + 1);
      } else if (ch === '[') depth++;
      else if (ch === ']') depth--;
    }
    return text;
  }

  /** 解析 LLM 结构化输出：直接解析失败时，尝试「截断渐进解析」——丢弃末尾不完整元素，保留前面完整数据 */
  private parseStructured(text: string): any {
    const raw = text.trim();
    const start = raw.indexOf('{');
    if (start === -1) {
      throw new Error(`响应中未找到 JSON 对象`);
    }
    const jsonText = this.extractRootObject(raw.slice(start));
    try {
      return JSON.parse(jsonText);
    } catch {
      /* 输出可能被 max_tokens 截断（JSON 不闭合），进入渐进兜底 */
    }

    // 正向扫描（跳过字符串内括号），收集所有「元素闭合点」
    const closePoints: number[] = [];
    const stack: string[] = [];
    let inString = false;
    let escaped = false;
    for (let i = 0; i < jsonText.length; i++) {
      const ch = jsonText[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{' || ch === '[') stack.push(ch);
      else if (ch === '}' || ch === ']') {
        const top = stack[stack.length - 1];
        if ((ch === '}' && top === '{') || (ch === ']' && top === '[')) {
          stack.pop();
          closePoints.push(i);
          if (closePoints.length > 30) closePoints.shift();
        }
      }
    }

    // 从最近一个闭合点往前逐个尝试「截断 + 补全括号」解析（越接近截断点保留数据越多）
    for (let k = closePoints.length - 1; k >= 0; k--) {
      const slice = jsonText.slice(0, closePoints[k] + 1);
      try {
        const parsed = JSON.parse(this.repairTruncated(slice));
        this.logger.warn(`LLM 输出被截断，已渐进解析出部分数据（截断点前完整元素 ${closePoints.length} 个）`);
        return parsed;
      } catch { /* 试下一个候选 */ }
    }

    const lastBrace = jsonText.lastIndexOf('}');
    if (lastBrace > 0) {
      try {
        return JSON.parse(this.repairTruncated(jsonText.slice(0, lastBrace + 1)));
      } catch { /* fallthrough */ }
    }
    throw new Error('AI 返回内容无法解析为有效 JSON（已尝试截断渐进解析）');
  }

  /** 为被截断的 JSON 片段补全未闭合的引号与括号 */
  private repairTruncated(s: string): string {
    const stack: string[] = [];
    let inString = false;
    let escaped = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{' || ch === '[') stack.push(ch);
      else if (ch === '}' || ch === ']') {
        const top = stack[stack.length - 1];
        if ((ch === '}' && top === '{') || (ch === ']' && top === '[')) stack.pop();
      }
    }
    let tail = '';
    if (inString) tail += '"';
    while (stack.length) {
      tail += stack.pop() === '{' ? '}' : ']';
    }
    return s + tail;
  }

  /** 两阶段分析兜底：片段引用了但 assets 未定义的资产 → 自动补入（LLM 违约防御） */
  private mergeUnknownAssetRefs(data: any) {
    if (!data.assets) data.assets = {};
    const lists: Array<'characters' | 'props' | 'scenes'> = ['characters', 'props', 'scenes'];
    for (const list of lists) {
      if (!data.assets[list]) data.assets[list] = [];
    }
    const defined = new Set<string>(lists.flatMap((l) => (data.assets[l] || []).map((a: any) => a.name)));
    for (const ep of data.episodes || []) {
      for (const seg of ep.segments || []) {
        for (const list of lists) {
          for (const name of seg[list] || []) {
            if (!defined.has(name)) {
              data.assets[list].push({ name, description: '', prompt: '', prompt_cn: '' });
              defined.add(name);
              this.logger.warn(`片段引用未定义资产「${name}」，已自动补入 assets`);
            }
          }
        }
      }
    }
  }

  /** 兜底：剥离 prompt 中的中文字符（模板约束失效时防止中文残留进 AI 视频生成提示词）；剥离后为空则回退 prompt_cn */
  private sanitizePrompts(data: any) {
    const clean = (s: string) => (s || '')
      .replace(/[\u4e00-\u9fff，。、；：！？（）「」《》【】“”‘’·…—、]/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    const sanitize = (o: any) => {
      if (typeof o?.prompt === 'string' && o.prompt.trim()) {
        const cleaned = clean(o.prompt);
        if (cleaned) o.prompt = cleaned;
        else if (typeof o.prompt_cn === 'string' && o.prompt_cn.trim()) o.prompt = o.prompt_cn.trim();
      }
    };
    for (const ep of data.episodes || []) {
      for (const seg of ep.segments || []) sanitize(seg);
    }
    for (const list of ['characters', 'props', 'scenes']) {
      for (const a of data.assets?.[list] || []) sanitize(a);
    }
  }

  private validateAnalysis(data: any) {
    if (!data.title) data.title = '未命名短剧';
    if (!data.genre) data.genre = '其他';
    if (!data.episodeCount || data.episodeCount < 1) data.episodeCount = 1;
    if (!data.episodes || !Array.isArray(data.episodes)) data.episodes = [];
    data.episodes.forEach((ep: any, i: number) => {
      if (!ep.episodeNo) ep.episodeNo = i + 1;
      if (!ep.title) ep.title = `第${ep.episodeNo}集`;
      if (!ep.segments || !Array.isArray(ep.segments)) ep.segments = [];
      if (!ep.duration) ep.duration = 60;
      ep.segments.forEach((seg: any) => {
        if (!seg.segmentNo) seg.segmentNo = 1;
        if (!seg.duration) seg.duration = 5;
      });
    });
    if (!data.assets) data.assets = {};
    if (!data.assets.characters) data.assets.characters = [];
    if (!data.assets.props) data.assets.props = [];
    if (!data.assets.scenes) data.assets.scenes = [];

    const allCharNames = data.assets.characters.map((c: any) => c.name);
    const allPropNames = data.assets.props.map((p: any) => p.name);
    const allSceneNames = data.assets.scenes.map((s: any) => s.name);

    for (const ep of data.episodes) {
      for (const seg of ep.segments) {
        if (seg.characters) {
          for (const ref of seg.characters) {
            if (!allCharNames.includes(ref)) {
              this.logger.warn(`Segment references unknown character: ${ref}`);
            }
          }
        }
        if (seg.props) {
          for (const ref of seg.props) {
            if (!allPropNames.includes(ref)) {
              this.logger.warn(`Segment references unknown prop: ${ref}`);
            }
          }
        }
        if (seg.scenes) {
          for (const ref of seg.scenes) {
            if (!allSceneNames.includes(ref)) {
              this.logger.warn(`Segment references unknown scene: ${ref}`);
            }
          }
        }
      }
    }
  }

  async getModelInfo() {
    return this.aiService.getModelDisplayInfo();
  }
}
