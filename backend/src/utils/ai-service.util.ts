import { Injectable, Logger } from '@nestjs/common';
import { Interval, Timeout } from '@nestjs/schedule';
import { AdminService } from '../modules/admin/admin.service';
import { ModelConfigService } from '../modules/admin/model-config.service';
import { DistributedLockService } from '../common/services/distributed-lock.service';
import { NotifyService } from '../modules/notify/notify.service';
import axios, { AxiosInstance } from 'axios';
import { execSync, execFile } from 'child_process';
import { promisify } from 'util';
const execFileAsyncP = promisify(execFile);
import * as fs from 'fs';
import * as path from 'path';
import { assertSafeRemoteUrl, resolveSafeStaticPath } from '../common/utils/safe-download.util';
import {
  AGNES_IMAGE_ENDPOINT_CN,
  agnesLaneAttemptOrder,
  pickAgnesImageLane,
  resolveAgnesImageLanes,
  type AgnesImageLane,
} from './agnes-image-lanes';
import { createClient } from 'redis';

/**
 * 全站生图统一模型白名单（2026-11-05 用户需求）。
 * 只用这两款 Agnes 图像模型，其他厂商模型一律不调用。
 * 2.0 已按用户决定移除：官方 apihub 端点才有，且项目中国区 key 不支持。
 */
export const AGNES_IMAGE_MODELS = [
  'agnes-image-2.5-flash',
  'agnes-image-2.1-flash',
] as const;
export type AgnesImageModel = typeof AGNES_IMAGE_MODELS[number];

/** 中国区端点见 utils/agnes-image-lanes.ts 的 AGNES_IMAGE_ENDPOINT_CN（2026-11-25 多线路改造后统一在那儿定义） */

/** agnes-image-2.1/2.5-flash 官方支持的全部宽高比（图片生图片下拉用） */
export const AGNES_IMAGE_RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9'] as const;

export interface ImageGenerationOptions {
  prompt: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  style?: string;
  numImages?: number;
  model?: string;
  /** Agnes 图像尺寸档位（'1K' | '2K' | '3K' | '4K'），不传按 width/height 自动推档 */
  imageSize?: string;
  /** 指定宽高比（AGNES_IMAGE_RATIOS 之一）；不传则按 width/height 自动推断 */
  ratio?: string;
  /** 图生图/多图合成的参考图（已转好的公网 URL 或 Data URI Base64）；文生图不传 */
  referenceImages?: string[];
}

export interface VideoGenerationOptions {
  imageUrl?: string;
  media?: Array<{ type: string; url: string }>;
  prompt?: string;
  duration?: number;
  fps?: number;
  resolution?: string;
  ratio?: string;
  style?: string;
  model?: string;
  videoType?: 'i2v' | 't2v' | 'r2v';
}

export interface TTSOptions {
  text: string;
  voice?: string;
  speed?: number;
  emotion?: string;
}

const WAN3_QUOTA_LIMIT = 30;
const WAN3_QUOTA_WARN_THRESHOLD = 5;
const QUOTA_REDIS_KEY_PREFIX = 'wan3_quota:';
const QUOTA_REDIS_DAILY_PREFIX = 'wan3_quota_daily:';
/** 额度巡检周期（沿用原裸 setInterval 的 5 分钟） */
const QUOTA_CHECK_INTERVAL_MS = 5 * 60 * 1000;

@Injectable()
export class AIServiceUtil {
  private readonly logger = new Logger(AIServiceUtil.name);
  private clients: Map<string, AxiosInstance> = new Map();
  private providerCooldowns = new Map<string, number>();
  redisClient: any = null;

  constructor(
    private readonly adminService: AdminService,
    private readonly modelConfigService: ModelConfigService,
    private readonly lock: DistributedLockService,
    private readonly notify: NotifyService,
  ) {}

  async getRedis(): Promise<any> {
    if (this.redisClient) return this.redisClient;
    try {
      const client = createClient({
        url: `redis://${process.env.REDIS_HOST || 'localhost'}:${process.env.REDIS_PORT || 6379}/${process.env.REDIS_DB || 0}`,
        ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
      });
      client.on('error', () => { });
      await client.connect();
      this.redisClient = client;
      this.logger.log('[quota] Redis connected');
    } catch {
      this.redisClient = null;
      this.logger.warn('[quota] Redis unavailable, quota tracking disabled');
    }
    return this.redisClient;
  }

  /**
   * 额度巡检（2026-10-29 从裸 setInterval 迁到 ScheduleModule 托管）。
   * 用分布式锁包住：将来后端扩到多实例或拆出独立 worker 时，同一轮只有一个实例真跑，
   * 避免 N 个实例各自去打供应商的额度查询接口（既浪费配额也可能触发限流）。
   * 锁 TTL 240s < 巡检周期 300s，既保证一轮独占，也不会把下一轮挡死。
   */
  @Timeout(10_000)
  async initialQuotaCheck() {
    await this.quotaMonitorTick('startup');
  }

  @Interval(QUOTA_CHECK_INTERVAL_MS)
  async scheduledQuotaCheck() {
    await this.quotaMonitorTick('interval');
  }

  private async quotaMonitorTick(reason: 'startup' | 'interval') {
    const ran = await this.lock.runExclusive('quota-check', 240, () => this.checkQuotaStatus());
    if (ran && reason === 'startup') {
      this.logger.log(`[quota] Wan3.0 quota monitor running (every ${QUOTA_CHECK_INTERVAL_MS / 1000}s, limit=${WAN3_QUOTA_LIMIT}/model)`);
    }
  }

  async trackQuotaUsage(model: string): Promise<{ remaining: number; total: number; limited: boolean }> {
    try {
      const redis = await this.getRedis();
      if (!redis) return { remaining: WAN3_QUOTA_LIMIT, total: WAN3_QUOTA_LIMIT, limited: false };
      const today = new Date().toISOString().slice(0, 10);
      const totalKey = `${QUOTA_REDIS_KEY_PREFIX}${model}`;
      const dailyKey = `${QUOTA_REDIS_DAILY_PREFIX}${model}:${today}`;
      const totalUsed = await redis.incr(totalKey);
      await redis.expire(totalKey, 30 * 24 * 3600);
      await redis.incr(dailyKey);
      await redis.expire(dailyKey, 2 * 24 * 3600);
      const remaining = Math.max(0, WAN3_QUOTA_LIMIT - totalUsed);
      if (remaining <= WAN3_QUOTA_WARN_THRESHOLD) {
        this.logger.warn(`[quota] ⚠️ ${model} quota LOW: ${remaining}/${WAN3_QUOTA_LIMIT} remaining (today used: ${await redis.get(dailyKey)})`);
      } else {
        this.logger.log(`[quota] ${model}: ${remaining}/${WAN3_QUOTA_LIMIT} remaining`);
      }
      return { remaining, total: WAN3_QUOTA_LIMIT, limited: remaining <= 0 };
    } catch (err: any) {
      this.logger.warn(`[quota] Track failed: ${err.message}`);
      return { remaining: WAN3_QUOTA_LIMIT, total: WAN3_QUOTA_LIMIT, limited: false };
    }
  }

  async getQuotaStatus(): Promise<Record<string, { remaining: number; total: number; todayUsed: number }>> {
    const models = ['wan3.0-video-prime', 'wan3.0-video'];
    const result: Record<string, { remaining: number; total: number; todayUsed: number }> = {};
    try {
      const redis = await this.getRedis();
      if (!redis) {
        models.forEach(m => { result[m] = { remaining: WAN3_QUOTA_LIMIT, total: WAN3_QUOTA_LIMIT, todayUsed: 0 }; });
        return result;
      }
      const today = new Date().toISOString().slice(0, 10);
      for (const model of models) {
        const totalKey = `${QUOTA_REDIS_KEY_PREFIX}${model}`;
        const dailyKey = `${QUOTA_REDIS_DAILY_PREFIX}${model}:${today}`;
        const totalUsed = parseInt(await redis.get(totalKey) || '0', 10);
        const todayUsed = parseInt(await redis.get(dailyKey) || '0', 10);
        result[model] = {
          remaining: Math.max(0, WAN3_QUOTA_LIMIT - totalUsed),
          total: WAN3_QUOTA_LIMIT,
          todayUsed,
        };
      }
    } catch {
      models.forEach(m => { result[m] = { remaining: WAN3_QUOTA_LIMIT, total: WAN3_QUOTA_LIMIT, todayUsed: 0 }; });
    }
    return result;
  }

  async checkQuotaStatus(): Promise<void> {
    try {
      const status = await this.getQuotaStatus();
      for (const [model, info] of Object.entries(status)) {
        if (info.remaining <= 0) {
          this.logger.error(`[quota] 🚫 ${model} QUOTA EXHAUSTED! (${info.total - info.remaining}/${info.total} used)`);
        } else if (info.remaining <= WAN3_QUOTA_WARN_THRESHOLD) {
          this.logger.warn(`[quota] ⚠️ ${model} running low: ${info.remaining} remaining (today: ${info.todayUsed})`);
        } else {
          this.logger.log(`[quota] ${model}: ${info.remaining}/${info.remaining + (info.total - info.remaining)} remaining`);
        }
      }
    } catch (err: any) {
      this.logger.warn(`[quota] Status check failed: ${err.message}`);
    }
  }

  async assertQuotaAvailable(model: string): Promise<void> {
    const status = await this.getQuotaStatus();
    const info = status[model];
    if (info && info.remaining <= 0) {
      // 额度耗尽时用户侧只看到「生成失败」，日志里曾经堆过 16 条 warn 而无人知晓。
      // 这里告警而不是等下次有人来翻日志。alert() 自身不抛异常，不影响下面照常 throw。
      void this.notify.alert(
        `llm-quota:${model}`,
        `模型 ${model} 免费额度已用完`,
        `remaining=0，total=${info.total}。所有走该模型的生成都会失败，` +
        `直到额度重置或充值。触发点：assertQuotaAvailable()`,
      );
      throw new Error(`🚫 ${model} 免费额度已用完（${info.total}/${info.total}），请等待额度重置或联系管理员充值`);
    }
  }

  onModuleDestroy(): void {
    // 巡检定时器已由 ScheduleModule 托管（停机自动清理），这里只关自己建的 Redis 连接
    if (this.redisClient) this.redisClient.quit().catch(() => { });
  }

  private async getActiveModels(capability: string, subCapability?: string) {
    if (subCapability) {
      return this.modelConfigService.findActive(capability, subCapability);
    }
    return this.modelConfigService.findActive(capability);
  }

  private validateModelParams(model: any, options: { resolution?: string; ratio?: string; duration?: number }) {
    const errors: string[] = [];
    if (model.supported_resolutions) {
      const resolutions = JSON.parse(model.supported_resolutions);
      if (options.resolution) {
        const lowerRes = options.resolution.toLowerCase();
        const matched = resolutions.find((r: string) => r.toLowerCase() === lowerRes);
        if (!matched) {
          errors.push(`分辨率 ${options.resolution} 不被 ${model.model_name} 支持（支持: ${resolutions.join(', ')}）`);
        }
      }
    }
    if (model.supported_ratios) {
      const ratios = JSON.parse(model.supported_ratios);
      if (options.ratio) {
        const matched = ratios.find((r: string) => r === options.ratio);
        if (!matched) {
          errors.push(`比例 ${options.ratio} 不被 ${model.model_name} 支持（支持: ${ratios.join(', ')}）`);
        }
      }
    }
    if (model.min_duration && options.duration && options.duration < model.min_duration) {
      errors.push(`时长 ${options.duration}s 小于 ${model.model_name} 最短 ${model.min_duration}s`);
    }
    if (model.max_duration && options.duration && options.duration > model.max_duration) {
      errors.push(`时长 ${options.duration}s 超过 ${model.model_name} 最长 ${model.max_duration}s`);
    }
    return errors;
  }

  private logModelUsage(modelId: string, prompt: string, success: boolean, errorMsg?: string) {
    this.logger.log(`[MODEL_USAGE] model=${modelId} success=${success} prompt_preview=${prompt.slice(0, 80)}${errorMsg ? ` error=${errorMsg}` : ''}`);
  }

  private async getApiKey(key: string): Promise<string | null> {
    return this.adminService.getConfigValue(key);
  }

  private async getConfigValue(key: string): Promise<string | null> {
    return this.adminService.getConfigValue(key);
  }

  /** Public config getter for consumers outside this util (e.g. video.processor) */
  async getConfig(key: string): Promise<string | null> {
    return this.getConfigValue(key);
  }

  private isProviderOnCooldown(provider: string): boolean {
    const until = this.providerCooldowns.get(provider);
    return !!until && Date.now() < until;
  }

  private cooldownProvider(provider: string, ms = 10000): void {
    const until = Date.now() + ms;
    this.providerCooldowns.set(provider, until);
    this.logger.warn(`Provider ${provider} 冷却 ${ms}ms → ${new Date(until).toISOString().slice(11, 19)}`);
  }

  /** Generate image from text prompt using configured AI provider */
  async generateImage(options: ImageGenerationOptions): Promise<string[]> {
    // 2026-11-05：全站生图统一走 Agnes，忽略 image_provider 的 DB 配置
    const provider = 'agnes';

    // Inject style keywords and strip conflicting ones
    if (options.style === 'realistic') {
      let p = options.prompt
        .replace(/\banime style\b[,，]?\s*/gi, '')
        .replace(/动漫风格[的]?[,，]?\s*/g, '')
        .replace(/动漫[的]?风格[,，]?\s*/g, '')
        .replace(/Animation[,，]?\s*/gi, '')
        .replace(/Japanese anime[,，]?\s*/gi, '')
        .replace(/二次元[的]?[,，]?\s*/g, '')
        .replace(/日漫[的]?[,，]?\s*/g, '')
        .replace(/赛璐珞[的]?[,，]?\s*/g, '')
        .replace(/日系动画[的]?[,，]?\s*/g, '')
        .replace(/日系[的]?[,，]?\s*/g, '')
        .replace(/厚涂[的]?[,，]?\s*/g, '')
        .replace(/线稿[的]?[,，]?\s*/g, '')
        .replace(/插画[的]?[,，]?\s*/g, '')
        .replace(/立绘[的]?[,，]?\s*/g, '')
        .replace(/卡通[的]?[,，]?\s*/g, '')
        .replace(/动漫[的]?[,，]?\s*/g, '')
        .replace(/动画[的]?[,，]?\s*/g, '')
        .replace(/\banime\b[,，]?\s*/gi, '')
        .replace(/\bcartoon\b[,，]?\s*/gi, '')
        .replace(/\bmanga\b[,，]?\s*/gi, '')
        .replace(/\bchibi\b[,，]?\s*/gi, '')
        .replace(/\billustration\b[,，]?\s*/gi, '');
      options = { ...options, prompt: `photorealistic,highly detailed real person,${p}` };
    } else if (options.style === 'anime') {
      let p = options.prompt.replace(/\bphotorealistic[,，]?\s*/gi, '').replace(/真人实拍质感[,，]?\s*/g, '').replace(/超写实风格[,，]?\s*/g, '').replace(/真实照片[,，]?\s*/g, '');
      options = { ...options, prompt: `anime style,动漫风格,Animation,Japanese anime,セル画調,精美二次元,${p}` };
    }
    // 只允许 Agnes 两款（2.5 / 2.1）；任何非白名单模型一律忽略并回落到默认 2.5
    if (options.model && !AGNES_IMAGE_MODELS.includes(options.model as AgnesImageModel)) {
      this.logger.warn(`非 Agnes 生图模型已禁用: ${options.model}，改用 ${AGNES_IMAGE_MODELS[0]}`);
      options = { ...options, model: undefined };
    }
    // If a specific model is requested, route by model prefix and use exclusively
    if (options.model) {
      this.logger.log(`Using requested image model: ${options.model}`);
      try {
        if (options.model.startsWith('ep-')) {
          const key = await this.getApiKey('volcengine_api_key');
          if (key) return await this.generateImageWithSeedream(key, options);
          throw new Error('火山引擎 Key 未配置，无法使用 ' + options.model);
        }
        if (options.model.startsWith('wan') || options.model.startsWith('wanx') || options.model.startsWith('happyhorse')) {
          const key = await this.getApiKey('tongyi_api_key');
          if (key) return await this.generateImageWithTongyi(key, options);
          throw new Error('阿里云 Key 未配置，无法使用 ' + options.model);
        }
        if (options.model.startsWith('CogView') || options.model.startsWith('cogview')) {
          const key = await this.getApiKey('zai_api_key');
          if (key) return await this.generateImageWithZhipu(key, options);
          throw new Error('智谱 Key 未配置，无法使用 ' + options.model);
        }
        if (options.model.startsWith('dall-e')) {
          const key = await this.getApiKey('openai_api_key');
          if (key) return await this.generateImageWithOpenAI(key, options);
          throw new Error('OpenAI Key 未配置，无法使用 ' + options.model);
        }
        if (options.model.startsWith('sensenova-')) {
          const key = await this.getApiKey('sensenova_api_key');
          if (key) return await this.generateImageWithSenseNova(key, options);
          throw new Error('SenseNova Key 未配置，无法使用 ' + options.model);
        }
        if (options.model.startsWith('agnes-image')) {
          const key = await this.getApiKey('agnes_api_key');
          if (key) return await this.generateImageWithAgnes(key, options);
          throw new Error('Agnes Key 未配置，无法使用 ' + options.model);
        }
      } catch (err: any) {
        this.logger.warn(`Requested image model ${options.model} failed: ${err.message}. Falling back to auto mode.`);
        delete options.model;
      }
      // Requested model failed — fall through to auto mode
    }

    const isRealistic = options.style === 'realistic';

    // Realistic → 通义万相 (阿里云); Anime → 智谱 CogView-4
    const tongyiKey = await this.getApiKey('tongyi_api_key');
    const zhipuKey = await this.getApiKey('zai_api_key');

    if (provider !== 'agnes' && isRealistic && tongyiKey) {
      this.logger.log('Using 阿里云通义万相 for image generation (realistic)');
      try { return await this.generateImageWithTongyi(tongyiKey, options); }
      catch (err: any) { this.logger.warn(`通义万相 failed: ${err.message}`); }
    }

    // === 全站生图统一入口（2026-11-05）===
    // 到此只剩 Agnes：不再回退到通义 / 智谱 / 商汤 / 火山 / OpenAI。
    if (provider === 'agnes') {
      const key = await this.getApiKey('agnes_api_key');
      if (!key) throw new Error('Agnes Key 未配置，无法生成图片');
      return await this.generateImageWithAgnes(key, options);
    }

    // Forced provider routing (non-auto)
    if (provider === 'volcengine') {
      const key = await this.getApiKey('volcengine_api_key');
      if (key) {
        this.logger.log('Using 火山引擎 Seedream (forced) for image generation');
        try { return await this.generateImageWithSeedream(key, options); }
        catch (err: any) { this.logger.warn(`Seedream failed: ${err.message}`); }
      }
    } else if (provider === 'openai') {
      const key = await this.getApiKey('openai_api_key');
      if (key) {
        this.logger.log('Using OpenAI DALL·E (forced) for image generation');
        try { return await this.generateImageWithOpenAI(key, options); }
        catch (err: any) { this.logger.warn(`OpenAI failed: ${err.message}`); }
      }
    } else if (provider === 'zhipu') {
      const key = await this.getApiKey('zai_api_key');
      if (key) {
        this.logger.log('Using 智谱 CogView-4 (forced) for image generation');
        try { return await this.generateImageWithZhipu(key, options); }
        catch (err: any) { this.logger.warn(`CogView-4 failed: ${err.message}`); }
      }
    }

    // Auto mode fallback chain (priority: Agnes → 百炼 → 商汤 → 火山 → OpenAI → 智谱)
    // 2026-10-21 全站生图模型切换：Agnes Image 2.5 Flash 提为首选（中国区端点 api.agnes-ai.cn，全档免费）
    const openaiKey = await this.getApiKey('openai_api_key');
    const volcKey = await this.getApiKey('volcengine_api_key');

    const agnesImgKey = await this.getApiKey('agnes_api_key');
    if (agnesImgKey) {
      this.logger.log('Using Agnes Image 2.5 Flash for image generation (primary)');
      try { return await this.generateImageWithAgnes(agnesImgKey, options); }
      catch (err: any) { this.logger.warn(`Agnes image failed: ${err.message}`); }
    }
    if (tongyiKey) {
      this.logger.log('Using 通义万相 for image generation');
      try { return await this.generateImageWithTongyi(tongyiKey, options); }
      catch (err: any) { this.logger.warn(`通义万相 failed: ${err.message}`); }
    }
    // 阿里云额度用尽/停用后的后备（2026-09-30 接入，公测免费）
    const senseNovaKey = await this.getApiKey('sensenova_api_key');
    if (senseNovaKey) {
      this.logger.log('Using SenseNova (商汤) for image generation (fallback)');
      try { return await this.generateImageWithSenseNova(senseNovaKey, options); }
      catch (err: any) { this.logger.warn(`SenseNova failed: ${err.message}`); }
    }
    if (volcKey) {
      this.logger.log('Using 火山引擎 Seedream for image generation');
      try { return await this.generateImageWithSeedream(volcKey, options); }
      catch (err: any) { this.logger.warn(`Seedream failed: ${err.message}`); }
    }
    if (openaiKey) {
      this.logger.log('Using OpenAI DALL·E for image generation');
      try { return await this.generateImageWithOpenAI(openaiKey, options); }
      catch (err: any) { this.logger.warn(`OpenAI failed: ${err.message}`); }
    }
    if (zhipuKey) {
      this.logger.log('Using 智谱 CogView-4 for image generation');
      try {
        return await this.generateImageWithZhipu(zhipuKey, options);
      } catch (err: any) {
        this.logger.warn(`CogView-4 failed: ${err.message}`);
      }
    }

    this.logger.warn('No image API key configured. Using placeholder image.');
    return [this.getPlaceholderImage(options)];
  }

  /** Generate image using OpenAI DALL·E */
  private async generateImageWithOpenAI(
    apiKey: string,
    options: ImageGenerationOptions,
  ): Promise<string[]> {
    try {
      const response = await axios.post(
        'https://api.openai.com/v1/images/generations',
        {
          model: 'dall-e-3',
          prompt: options.prompt,
          n: options.numImages || 1,
          size: `${options.width || 1024}x${options.height || 1024}`,
          quality: 'standard',
        },
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 120000,
        },
      );
      return (response.data.data || []).map((img: any) => img.url);
    } catch (err: any) {
      this.logger.error(`OpenAI image generation failed: ${err.message}`);
      throw err;
    }
  }

  /** Generate image using 智谱 CogView-4 — OpenAI compatible */
  private async generateImageWithZhipu(
    apiKey: string,
    options: ImageGenerationOptions,
  ): Promise<string[]> {
    const maxRetries = 2;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        if (attempt > 0) {
          const delay = attempt * 3000;
          this.logger.log(`CogView-4 重试 (${attempt}/${maxRetries})，等待 ${delay}ms`);
          await new Promise(r => setTimeout(r, delay));
        }
        const response = await axios.post(
          'https://api.z.ai/api/paas/v4/images/generations',
          {
            model: 'CogView-4-250304',
            prompt: options.prompt,
            n: options.numImages || 1,
            size: `${options.width || 1024}x${options.height || 1024}`,
            watermark: false,
          },
          {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            timeout: 120000,
          },
        );
        return (response.data.data || []).map((img: any) => img.url);
      } catch (err: any) {
        const status = err.response?.status;
        if (status === 429 && attempt < maxRetries) {
          this.logger.warn(`CogView-4 限频 429，准备重试 (${attempt + 1}/${maxRetries})`);
          continue;
        }
        this.logger.error(`CogView-4 image generation failed: ${err.message}`);
        throw err;
      }
    }
    throw new Error('CogView-4 重试次数已耗尽');
  }

  /** Generate image using 火山引擎 Seedream (豆包) — OpenAI compatible */
  private async generateImageWithSeedream(
    apiKey: string,
    options: ImageGenerationOptions,
  ): Promise<string[]> {
    const w = options.width || 1080;
    const h = options.height || 1920;
    let size = '1024x1024';
    if (w / h > 1.5) size = '2560x1440';
    else if (h / w > 1.5) size = '1440x2560';
    else if (w / h > 1.2) size = '2304x1728';
    else if (h / w > 1.2) size = '1728x2304';

    const models = await this.getActiveModels('image');
    const volcengineModels = models.filter((m: any) => m.provider === 'volcengine' && m.model_id.startsWith('ep-'));
    const modelIds = volcengineModels.length ? volcengineModels.map((m: any) => m.model_id) : [
      'ep-20260715151858-tt8z7',
      'ep-20260410175357-mm5sq',
    ];

    let lastError: any;
    for (const modelId of modelIds) {
      try {
        const dbModel = volcengineModels.find((m: any) => m.model_id === modelId);
        if (dbModel) {
          const errs = this.validateModelParams(dbModel, {});
          if (errs.length) { this.logger.warn(`Seedream ${modelId} param validation: ${errs.join(', ')}`); }
        }

        this.logger.log(`Trying Seedream model: ${modelId}`);
        const response = await axios.post(
          'https://ark.cn-beijing.volces.com/api/v3/images/generations',
          { model: modelId, prompt: options.prompt, size, n: options.numImages || 1, response_format: 'url', watermark: false },
          { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 120000 },
        );
        const urls = (response.data.data || []).map((img: any) => img.url).filter(Boolean);
        if (urls.length > 0) {
          this.logger.log(`Seedream (${modelId}) generated ${urls.length} image(s)`);
          this.logModelUsage(modelId, options.prompt, true);
          return urls;
        }
      } catch (err: any) {
        lastError = err;
        const errMsg = err.response?.data?.error?.message || err.message;
        this.logger.warn(`Seedream model ${modelId} failed: ${errMsg}`);
        this.logModelUsage(modelId, options.prompt, false, errMsg);
        if (errMsg.includes('not activated') || errMsg.includes('ModelNotOpen') || err.response?.status === 404) continue;
        throw err;
      }
    }

    this.logger.error(`All Seedream models failed. Last error: ${lastError?.message}`);
    throw lastError || new Error('All Seedream models unavailable');
  }

  /** 请求尺寸 → 模型支持尺寸（精确匹配优先，否则取宽高比最接近的一档） */
  private pickImageSize(width: number | undefined, height: number | undefined, allowed: string[]): string {
    const w = width || 1080;
    const h = height || 1920;
    const req = `${w}*${h}`;
    if (allowed.includes(req)) return req;
    const ratio = w / h;
    return allowed.reduce((best, s) => {
      const [sw, sh] = s.split('*').map(Number);
      const [bw, bh] = best.split('*').map(Number);
      return Math.abs(sw / sh - ratio) < Math.abs(bw / bh - ratio) ? s : best;
    });
  }

  /**
   * qwen-image / qwen-mt-image 系列专用（2026-09-29 实测）：
   * ⚠️ 这些模型只接受 multimodal-generation + input.messages（同步返回图片 URL）；
   *    打旧的 text2image/image-synthesis 端点一律 400 InvalidParameter "url error"。
   * ⚠️ 不接受 n>1（n:2 同样 400）→ 拆成多次单图请求。
   */
  private async generateImageWithQwenMessage(
    apiKey: string,
    model: string,
    options: ImageGenerationOptions,
  ): Promise<string[]> {
    const allowedSizes = ['1024*1024', '768*1344', '720*1280', '1280*720'];
    const size = this.pickImageSize(options.width, options.height, allowedSizes);
    const count = Math.max(1, options.numImages || 1);
    const parameters: Record<string, any> = { size, n: 1, watermark: false };
    if (options.negativePrompt) parameters.negative_prompt = options.negativePrompt;

    const urls: string[] = [];
    for (let i = 0; i < count; i++) {
      try {
        const res = await axios.post(
          'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
          {
            model,
            input: { messages: [{ role: 'user', content: [{ text: options.prompt }] }] },
            parameters,
          },
          { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 120000 },
        );
        const content = res.data?.output?.choices?.[0]?.message?.content;
        const url = Array.isArray(content)
          ? (content.find((c: any) => c && typeof c.image === 'string') || {}).image
          : null;
        if (!url) throw new Error('multimodal-generation 返回体里没有图片');
        this.logger.log(`通义万相 ${model} generated ${i + 1}/${count} image(s) via multimodal-generation`);
        urls.push(url);
      } catch (err: any) {
        const msg = err.response?.data?.message || err.response?.data?.error?.message || err.message;
        if (/sensitive|policy|illegal|violate|security|inappropriate|内容安全|违规/i.test(String(msg))) {
          const e: any = new Error('提示词未通过内容安全审核，请避免使用真实公众人物姓名，改用角色描述');
          e.noRetry = true;
          throw e;
        }
        // qwen 端点失败（缺图/400/403/超时…）一律换下一个模型，内容安全除外
        err.qwenMsg = true;
        throw err;
      }
    }
    return urls;
  }

  /** Generate image using Tongyi Wanxiang (通义万相) */
  private async generateImageWithTongyi(
    apiKey: string,
    options: ImageGenerationOptions,
  ): Promise<string[]> {
    const models = (await this.getActiveModels('image'))
      .filter((m: any) => m.provider === 'aliyun')
      .map((m: any) => m.model_id);
    if (!models.length) {
      // 「用完即停」语义（2026-09-30）：阿里云 image 行全停用/无行 → 不再硬编码兜底 qwen 列表，
      // 直接抛错交棒后备链（商汤 SenseNova → Agnes → 火山 → OpenAI → 智谱）
      throw new Error('阿里云图像模型已全部停用或不存在，跳过通义万相');
    }
    const fallbackModels = models;

    const allowedSizes = ['1024*1024', '720*1280', '1280*720', '768*1152'];

    let lastError: any;
    for (const model of fallbackModels) {
      try {
        this.logger.log(`Trying 通义万相 image model: ${model}`);

        // qwen-image / qwen-mt-image 系列走 multimodal-generation（旧端点对它们一律 400）
        if (/^qwen-image|^qwen-mt-image/.test(model)) {
          const urls = await this.generateImageWithQwenMessage(apiKey, model, options);
          this.logModelUsage(model, options.prompt, true);
          return urls;
        }

        const reqWidth = options.width || 1080;
        const reqHeight = options.height || 1920;
        const reqSize = `${reqWidth}*${reqHeight}`;
        let size = allowedSizes.includes(reqSize) ? reqSize : null;
        if (!size) {
          const ratio = reqWidth / reqHeight;
          size = allowedSizes.reduce((best, s) => {
            const [w, h] = s.split('*').map(Number);
            const diff = Math.abs(w / h - ratio);
            const bestDiff = Math.abs(Number(best.split('*')[0]) / Number(best.split('*')[1]) - ratio);
            return diff < bestDiff ? s : best;
          });
          this.logger.log(`${model} size ${reqSize} not supported, using ${size} (closest ratio)`);
        }

        const submitRes = await axios.post(
          'https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis',
          {
            model,
            input: {
              prompt: options.prompt,
              negative_prompt: options.negativePrompt,
            },
            parameters: {
              size,
              n: options.numImages || 1,
              watermark: false,
            },
          },
          {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              'X-DashScope-Async': 'enable',
            },
            timeout: 30000,
          },
        );

        // Try synchronous result first
        const syncResults = submitRes.data?.output?.results;
        if (syncResults && syncResults.length > 0) {
          this.logger.log(`通义万相 ${model} generated ${syncResults.length} image(s) synchronously`);
          this.logModelUsage(model, options.prompt, true);
          return syncResults.map((r: any) => r.url);
        }

        // Async mode — poll for result
        const taskId = submitRes.data?.output?.task_id || submitRes.data?.output?.taskId;
        if (!taskId) {
          this.logger.warn(`通义万相 ${model} no sync results and no task_id, trying next model...`);
          continue;
        }

        this.logger.log(`通义万相 image task submitted: ${taskId} (model: ${model})`);

        for (let i = 0; i < 60; i++) {
          const interval = i < 15 ? 2000 : 5000;
          await this.delay(interval);
          const pollRes = await axios.get(
            `https://dashscope.aliyuncs.com/api/v1/tasks/${taskId}`,
            {
              headers: { Authorization: `Bearer ${apiKey}` },
              timeout: 15000,
            },
          );
          const status = pollRes.data.output?.task_status || pollRes.data.status;
          if (status === 'SUCCEEDED' || status === 'succeeded') {
            const results = pollRes.data.output?.results || [];
            if (results.length > 0) {
              this.logger.log(`通义万相 ${model} generated ${results.length} image(s)`);
              this.logModelUsage(model, options.prompt, true);
              return results.map((r: any) => r.url);
            }
            this.logger.warn(`通义万相 ${model} succeeded but no images in results`);
            continue;
          }
          if (status === 'FAILED' || status === 'failed') {
            const msg = pollRes.data.output?.message || 'unknown';
            this.logger.warn(`通义万相 ${model} task failed: ${msg}`);
            const lowerMsg = msg.toLowerCase();
            if (lowerMsg.includes('sensitive') || lowerMsg.includes('policy') || lowerMsg.includes('illegal') || lowerMsg.includes('violate') || lowerMsg.includes('security')) {
              throw new Error(`提示词未通过内容安全审核，请避免使用真实公众人物姓名，改用角色描述`);
            }
            throw new Error(`通义万相 image task failed: ${msg}`);
          }
          if (i % 10 === 0) {
            this.logger.log(`通义万相 ${model} task ${taskId}: ${status} (${Math.round(i * (i < 15 ? 2 : 5))}s)`);
          }
        }
        this.logger.warn(`通义万相 ${model} task timed out, trying next model...`);
        continue;
      } catch (err: any) {
        lastError = err;
        const errMsg = err.response?.data?.message || err.message;
        this.logger.warn(`通义万相 ${model} failed: ${errMsg}`);
        this.logModelUsage(model, options.prompt, false, errMsg);
        if (err.noRetry) throw err; // 内容安全等业务错误，换模型无意义
        if (err.qwenMsg || err.response?.status === 403 || err.response?.status === 400) {
          this.logger.warn(`${model} 尝试失败 (${err.response?.status || 'ERR'})，尝试下一个模型...`);
          continue;
        }
        throw err;
      }
    }

    this.logger.error(`All 通义万相 image models failed. Last error: ${lastError?.message}`);
    throw lastError || new Error('All 通义万相 image models unavailable');
  }

  /** 请求尺寸 → SenseNova 合法尺寸（32 的倍数、512~4096、宽高比最大 3:1） */
  private pickSenseNovaSize(width?: number, height?: number): string {
    const clamp32 = (v: number) => Math.max(512, Math.min(4096, Math.round(v / 32) * 32));
    let w = clamp32(width || 1280);
    let h = clamp32(height || 720);
    if (w / h > 3) w = h * 3;   // h 已是 32 倍数 → 乘 3 仍是 32 倍数
    if (h / w > 3) h = w * 3;
    return `${w}x${h}`;
  }

  /**
   * SenseNova (商汤) 文生图后备（2026-09-30 实测探针 2/2 通过）：
   * POST https://token.sensenova.cn/v1/images/generations（OpenAI 兼容）
   * ⚠️ n 只支持 1 → 按张数拆多次请求；
   * ⚠️ response_format 默认 b64_json → 显式传 'url'（URL 24h 过期，调用方需及时下载）；
   * ⚠️ watermark 默认 true → 显式 false 才是公测无水印原图；
   * ⚠️ prompt_extend 默认 true → 显式 false 保提示词忠实（避免风格漂移）；
   * ⚠️ size 为 32 的倍数、512~4096、最大 3:1；错误 429 = 积分限流。
   * 公测免费：1,500 次/5 小时/模型 + 滚动积分池；usage 单张 ≈ 4.4k~4.6k tokens。
   */
  private async generateImageWithSenseNova(
    apiKey: string,
    options: ImageGenerationOptions,
  ): Promise<string[]> {
    const requested = options.model && options.model.startsWith('sensenova-') ? [options.model] : [];
    const models = requested.length ? requested : ['sensenova-u1.5-lite', 'sensenova-u1.5-fast'];
    const size = this.pickSenseNovaSize(options.width, options.height);
    const count = Math.max(1, options.numImages || 1);

    let lastError: any;
    for (const model of models) {
      const urls: string[] = [];
      for (let i = 0; i < count; i++) {
        try {
          const res = await axios.post(
            'https://token.sensenova.cn/v1/images/generations',
            {
              model,
              prompt: options.prompt,
              n: 1,
              size,
              response_format: 'url',
              watermark: false,
              prompt_extend: false,
            },
            { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 120000 },
          );
          const url = res.data?.data?.[0]?.url;
          if (!url) throw new Error('SenseNova 返回体里没有图片');
          urls.push(url);
        } catch (err: any) {
          lastError = err;
          const msg = err.response?.data?.detail || err.response?.data?.error?.message || err.response?.data?.message || err.message;
          this.logger.warn(`SenseNova ${model} image ${i + 1}/${count} failed (HTTP ${err.response?.status || 'ERR'}): ${msg}`);
          if (/sensitive|policy|illegal|violate|security|inappropriate|内容安全|违规/i.test(String(msg))) {
            const e: any = new Error('提示词未通过内容安全审核，请避免使用真实公众人物姓名，改用角色描述');
            e.noRetry = true;
            throw e;
          }
          break; // 换下一个模型
        }
      }
      if (urls.length === count) {
        this.logger.log(`SenseNova ${model} generated ${urls.length} image(s) (size ${size})`);
        this.logModelUsage(model, options.prompt, true);
        return urls;
      }
      this.logModelUsage(model, options.prompt, false, lastError?.message);
    }

    this.logger.error(`All SenseNova image models failed. Last error: ${lastError?.message}`);
    throw lastError || new Error('All SenseNova image models unavailable');
  }

  /** 请求尺寸 → Agnes 图像尺寸档（1K/2K/3K/4K）+ 最近比例（1:1/16:9/9:16/4:3/3:4/3:2/2:3/21:9）
   *  forcedSize（前端「强度」下拉直传 1K/2K/3K/4K）优先于按像素推档 */
  private pickAgnesImageSize(width?: number, height?: number, forcedSize?: string): { size: string; ratio: string } {
    const w = width || 1280, h = height || 720;
    const mp = (w * h) / 1_000_000;
    const auto = mp <= 1.3 ? '1K' : mp <= 4.2 ? '2K' : mp <= 9.6 ? '3K' : '4K';
    const size = ['1K', '2K', '3K', '4K'].includes(forcedSize || '') ? (forcedSize as string) : auto;
    const target = w / h;
    const RATIOS: Array<[string, number]> = [['1:1', 1], ['16:9', 16 / 9], ['9:16', 9 / 16], ['4:3', 4 / 3], ['3:4', 3 / 4], ['3:2', 3 / 2], ['2:3', 2 / 3], ['21:9', 21 / 9]];
    let best = '16:9', diff = Infinity;
    for (const [name, r] of RATIOS) {
      const d = Math.abs(r - target);
      if (d < diff) { diff = d; best = name; }
    }
    return { size, ratio: best };
  }

  /**
   * Agnes Image 统一生图（2026-11-05 起全站唯一入口，体验价 $0）
   * POST https://api.agnes-ai.cn/v1/images/generations，用 agnes_api_key
   * - 2.1 / 2.5 参数一致：size 档位 '1K'/'2K'/'3K'/'4K' + ratio
   * - 图生图/多图合成：extra_body.image 数组（两款都支持；2026-11-05 图片生图片接入）
   * - response_format 必须放在 extra_body 内，不能放顶层
   */
  // === Agnes 账号级串行锁 + 429 退避重试（2026-11-11 P0 修复）===
  // Agnes 账号级串行（约 4~5 分钟/张），并发打必秒级 429。用 promise 链把所有 Agnes
  // 生图调用排队串行；链上任务成败都不卡死后续调用。AIServiceUtil 为单例，锁全局共享。
  //
  // 2026-11-25 多线路改造：锁从「全局一条链」改成「每条线路一条链」。
  // 一个账号 = 一条串行泳道；第二个 key 属于另一个账号，因此第二条链是**独立泳道**，
  // 两条并行即接近翻倍吞吐（而不是把同一个账号打出 429）。
  // 未配置第二把 key 时只存在 cn 一条链，行为与改造前完全一致。
  private agnesSerialByLane = new Map<string, Promise<unknown>>();
  /** laneId → 该线路上已排队（含正在执行）的任务数，用于「挑最闲的线路」做负载分担 */
  private agnesLanePending = new Map<string, number>();
  /** 平票轮转计数器（见 agnes-image-lanes.ts 的 pickAgnesImageLane 注释） */
  private agnesPickSeq = 0;

  private withAgnesSerial<T>(laneId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.agnesSerialByLane.get(laneId) ?? Promise.resolve();
    const next = prev.then(() => fn(), () => fn());
    this.agnesSerialByLane.set(laneId, next.then(() => undefined, () => undefined));
    return next;
  }

  /** 线路排队数（供挑线路与日志观测用） */
  private lanePending(laneId: string): number {
    return this.agnesLanePending.get(laneId) ?? 0;
  }

  /**
   * 解析可用生图线路。第二条线路仅当 system_configs 里
   * agnes_intl_api_key 与 agnes_intl_api_endpoint **都配好**时才启用（详见 agnes-image-lanes.ts）。
   */
  private async resolveAgnesLanes(cnApiKey: string) {
    const [intlKey, intlEndpoint] = await Promise.all([
      this.getApiKey('agnes_intl_api_key'),
      this.getConfigValue('agnes_intl_api_endpoint'),
    ]);
    return resolveAgnesImageLanes(cnApiKey, intlKey, intlEndpoint);
  }

  /** 线路冷却判定：复用 providerCooldowns，但用 agnes-lane: 前缀避免与 provider 级冷却互相干扰 */
  private isLaneOnCooldown(laneId: string): boolean {
    return this.isProviderOnCooldown(`agnes-lane:${laneId}`);
  }

  /**
   * 公共入口：按「最闲线路优先 + 失败转移到其余线路」执行。
   * 三条既有调用点（346/373/408）签名不变，线路在本方法内部解析。
   *
   * 失败转移的边界（重要）：
   *  - 内容安全类错误（err.noRetry）→ 立即上抛，**绝不换线路**。问题在提示词本身，
   *    换账号重打只会再失败一次，还可能给第二个账号留下违规记录。
   *  - 429/503/网络抖动且该线路退避重试已耗尽 → 给该线路打冷却，再试下一条。
   */
  private async generateImageWithAgnes(
    apiKey: string,
    options: ImageGenerationOptions,
  ): Promise<string[]> {
    const lanes = await this.resolveAgnesLanes(apiKey);
    const first = pickAgnesImageLane(
      lanes,
      Object.fromEntries(lanes.map((l) => [l.id, this.lanePending(l.id)])),
      (id) => this.isLaneOnCooldown(id),
      // 平票时轮流派给不同线路；否则相等排队数永远判给 lanes[0]（CN），国际站吃不到活
      this.agnesPickSeq++,
    );
    const order = agnesLaneAttemptOrder(lanes, first);

    if (!first && lanes.length > 1) {
      this.logger.warn(`全部 ${lanes.length} 条 Agnes 线路都在冷却中，仍按顺序各试一次`);
    } else if (lanes.length > 1) {
      this.logger.log(
        `Agnes 线路选择 → ${first!.label}（排队 ` +
        lanes.map((l) => `${l.id}=${this.lanePending(l.id)}`).join(' ') + `）`,
      );
    }

    let lastError: any;
    let failedLanes: string[] = [];
    for (const lane of order) {
      this.agnesLanePending.set(lane.id, this.lanePending(lane.id) + 1);
      try {
        const result = await this.withAgnesSerial(lane.id, () => this.generateImageWithAgnesImpl(lane, options));
        // 阶段3 3.1：故障转移成功也告警一次（提醒运维某条线路已不稳），但节流由 alert 内部处理
        if (failedLanes.length) {
          void this.notify.alert(
            'agnes-lane-failover',
            `Agnes 线路故障转移成功（${failedLanes.join('、')} → ${lane.label}）`,
            `前 ${failedLanes.length} 条线路失败，最终由 ${lane.label} 出图。请检查失败线路的额度/鉴权/网络。`,
          );
        }
        return result;
      } catch (err: any) {
        lastError = err;
        if (err?.noRetry) throw err; // 内容安全：不换线路，直接上抛
        failedLanes.push(lane.label);
        if (lane !== order[order.length - 1]) {
          // 还有下一条可试 → 把刚失败的线路短暂冷却，避免下个任务又撞上
          this.cooldownProvider(`agnes-lane:${lane.id}`, 30_000);
          this.logger.warn(`Agnes ${lane.label} 失败（${err?.message}），转移到下一条线路`);
        }
      } finally {
        const left = this.lanePending(lane.id) - 1;
        if (left > 0) this.agnesLanePending.set(lane.id, left);
        else this.agnesLanePending.delete(lane.id);
      }
    }
    // 阶段3 3.1：所有线路都失败 → 运维告警。此前只有 warn 日志，故障无人知晓。
    void this.notify.alert(
      'agnes-all-lanes-failed',
      'Agnes 全部线路生图失败',
      `${failedLanes.length} 条线路依次失败：${failedLanes.join('、') || '无可用线路'}。` +
      `最后错误：${String(lastError?.message || lastError).slice(0, 300)}。用户侧会看到生成失败。`,
    );
    throw lastError || new Error('Agnes 无可用线路');
  }

  /** 单张图对指定线路的 POST：遇 429/503/网络抖动按指数退避重试（最多 4 次 ≈ 5 分钟）；
   *  内容安全立即抛 noRetry；其他 4xx（鉴权等）不重试直接上抛。 */
  private async postAgnesWithRetry(
    apiKey: string,
    body: Record<string, unknown>,
    model: string,
    idx: number,
    endpoint: string = AGNES_IMAGE_ENDPOINT_CN,
    maxAttempts = 4,
  ): Promise<string> {
    let lastErr: any;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await axios.post(
          endpoint,
          body,
          { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 120000 },
        );
        const url = res.data?.data?.[0]?.url;
        if (!url) throw new Error('Agnes 返回体里没有图片');
        return url;
      } catch (err: any) {
        lastErr = err;
        const status = err.response?.status;
        const msg = err.response?.data?.error?.message || err.response?.data?.message || err.message || '';
        if (/sensitive|policy|illegal|violate|security|inappropriate|内容安全|违规/i.test(String(msg))) {
          const e: any = new Error('提示词未通过内容安全审核，请避免使用真实公众人物姓名，改用角色描述');
          e.noRetry = true;
          throw e;
        }
        const retryable = status === 429 || status === 503 || !status;
        if (!retryable || attempt >= maxAttempts) {
          this.logger.warn(`Agnes ${model} 图片#${idx} 失败（HTTP ${status || 'ERR'}，已尝试 ${attempt} 次）: ${msg}`);
          throw err;
        }
        const backoff = Math.min(160, 20 * 2 ** (attempt - 1)) * 1000;
        this.logger.warn(`Agnes ${model} 图片#${idx} 限流(HTTP ${status || 'ERR'})，第 ${attempt} 次重试前等待 ${backoff / 1000}s`);
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
    throw lastErr || new Error('Agnes 重试耗尽');
  }

  private async generateImageWithAgnesImpl(
    lane: AgnesImageLane,
    options: ImageGenerationOptions,
  ): Promise<string[]> {
    const apiKey = lane.apiKey;

    const requested = options.model && AGNES_IMAGE_MODELS.includes(options.model as AgnesImageModel) ? [options.model] : [];
    const models: string[] = requested.length ? [...requested] : [...AGNES_IMAGE_MODELS];
    const { size, ratio: autoRatio } = this.pickAgnesImageSize(options.width, options.height, options.imageSize);
    // 图片生图片由用户指定比例；非白名单值回落自动推断
    const ratio = options.ratio && AGNES_IMAGE_RATIOS.includes(options.ratio as any)
      ? options.ratio : autoRatio;
    const count = Math.max(1, options.numImages || 1);

    let lastError: any;
    for (const model of models) {
      const urls: string[] = [];
      for (let i = 0; i < count; i++) {
        const body: Record<string, unknown> = {
          model,
          prompt: options.prompt,
          size,
          ratio,
          n: 1,
          // 官方要求：文生图不带 image；图生图/多图合成才带，且 response_format 必须在 extra_body 内
          extra_body: {
            response_format: 'url',
            ...(options.referenceImages?.length ? { image: options.referenceImages } : {}),
          },
        };
        try {
          const url = await this.postAgnesWithRetry(apiKey, body, model, i + 1, lane.endpoint);
          urls.push(url);
        } catch (err: any) {
          lastError = err;
          if (err?.noRetry) throw err; // 内容安全：立即向上抛，不换模型
          break; // 换下一个模型
        }
      }
      if (urls.length === count) {
        this.logger.log(`Agnes ${model} generated ${urls.length} image(s) (size ${size}, ratio ${ratio})`);
        this.logModelUsage(model, options.prompt, true);
        return urls;
      }
      this.logModelUsage(model, options.prompt, false, lastError?.message);
    }

    this.logger.error(`All Agnes image models failed. Last error: ${lastError?.message}`);
    throw lastError || new Error('All Agnes image models unavailable');
  }

  /** Generate video from image/text using configured AI provider */
  async generateVideo(options: VideoGenerationOptions, textPrompt?: string, onProgress?: (progress: number) => void): Promise<string> {
    const provider = await this.getConfigValue('video_provider') || 'auto';

    // Inject style keywords and strip conflicting ones
    if (options.style === 'realistic' && textPrompt) {
      textPrompt = textPrompt.replace(/\banime style\b[,，]?\s*/gi, '').replace(/动漫风格[的]?[,，]?\s*/g, '').replace(/动漫[的]?风格[,，]?\s*/g, '').replace(/Animation[,，]?\s*/gi, '').replace(/Japanese anime[,，]?\s*/gi, '').replace(/二次元[的]?[,，]?\s*/g, '').replace(/日漫[的]?[,，]?\s*/g, '').replace(/赛璐珞[的]?[,，]?\s*/g, '').replace(/日系动画[的]?[,，]?\s*/g, '').replace(/日系[的]?[,，]?\s*/g, '').replace(/厚涂[的]?[,，]?\s*/g, '').replace(/线稿[的]?[,，]?\s*/g, '').replace(/插画[的]?[,，]?\s*/g, '').replace(/立绘[的]?[,，]?\s*/g, '').replace(/卡通[的]?[,，]?\s*/g, '').replace(/动漫[的]?[,，]?\s*/g, '').replace(/动画[的]?[,，]?\s*/g, '').replace(/\banime\b[,，]?\s*/gi, '').replace(/\bcartoon\b[,，]?\s*/gi, '').replace(/\bmanga\b[,，]?\s*/gi, '').replace(/\bchibi\b[,，]?\s*/gi, '').replace(/\billustration\b[,，]?\s*/gi, '');
      textPrompt = `photorealistic,${textPrompt}`;
    } else if (options.style === 'anime' && textPrompt) {
      textPrompt = textPrompt.replace(/\bphotorealistic[,，]?\s*/gi, '').replace(/真人实拍质感[,，]?\s*/g, '').replace(/超写实风格[,，]?\s*/g, '').replace(/真实照片[,，]?\s*/g, '');
      textPrompt = `anime style,动漫风格,Animation,精美二次元,${textPrompt}`;
    }

    // If a specific model is requested, route by model prefix and use exclusively
    // 2026-10-23 错峰重试保底：显式 agnes 走完整轮创建预算后，auto 二跳不得再打一遍 Agnes（防 10 次预算翻倍成 20 次）
    let agnesExplicitTried = false;
    if (options.model) {
      this.logger.log(`Using requested model: ${options.model}`);
      try {
        if (options.model.startsWith('ep-')) {
          const key = await this.getApiKey('volcengine_api_key');
          if (key) return await this.generateVideoWithSeedance(key, options, textPrompt, onProgress);
          throw new Error('火山引擎 Key 未配置，无法使用 ' + options.model);
        }
        if (options.model.startsWith('wan') || options.model.startsWith('wanx') || options.model.startsWith('happyhorse')) {
          const key = await this.getApiKey('tongyi_api_key');
          if (key) return await this.generateVideoWithTongyi(key, options, textPrompt, 0, onProgress);
          throw new Error('阿里云 Key 未配置，无法使用 ' + options.model);
        }
        if (options.model.startsWith('CogVideo')) {
          const key = await this.getApiKey('zai_api_key');
          if (key) return await this.generateVideoWithZhipu(key, options, textPrompt, onProgress);
          throw new Error('智谱 Key 未配置，无法使用 ' + options.model);
        }
        if (options.model.startsWith('agnes-')) {
          const key = await this.getApiKey('agnes_api_key');
          if (key) return await this.generateVideoWithAgnes(key, options, textPrompt, onProgress);
          throw new Error('Agnes Key 未配置，无法使用 ' + options.model);
        }
      } catch (err: any) {
        this.logger.warn(`Requested model ${options.model} failed: ${err.message}. Falling back to auto mode.`);
        if (options.model && options.model.startsWith('agnes-')) agnesExplicitTried = true;
        delete options.model; // clear specific model so auto mode uses full priority chain
      }
      // Requested model failed — fall through to auto mode
    }

    if (provider === 'volcengine') {
      const key = await this.getApiKey('volcengine_api_key');
      if (key) {
        this.logger.log('Using 火山引擎 Seedance (forced) for video generation');
        try { return await this.generateVideoWithSeedance(key, options, textPrompt, onProgress); }
        catch (err: any) { this.logger.error(`火山引擎失败: ${err.message}`); }
      } else { this.logger.warn('火山引擎 Key 未配置'); }
    } else if (provider === 'aliyun') {
      if (this.isProviderOnCooldown('aliyun')) {
        this.logger.warn('通义万相冷却中，跳过');
      } else {
        const key = await this.getApiKey('tongyi_api_key');
        if (key) {
          this.logger.log('Using 阿里云通义万相 (forced) for video generation');
          try { return await this.generateVideoWithTongyi(key, options, textPrompt, 0, onProgress); }
          catch (err: any) { this.logger.error(`通义万相失败: ${err.message}`); }
        } else { this.logger.warn('阿里云 Key 未配置'); }
      }
    } else if (provider === 'zhipu') {
      const key = await this.getApiKey('zai_api_key');
      if (key) {
        this.logger.log('Using 智谱 CogVideoX (forced) for video generation');
        try { return await this.generateVideoWithZhipu(key, options, textPrompt, onProgress); }
        catch (err: any) { this.logger.error(`智谱失败: ${err.message}`); }
      } else { this.logger.warn('智谱 Key 未配置'); }
    } else if (provider === 'runway') {
      const key = await this.getApiKey('runway_api_key');
      if (key) {
        this.logger.log('Using Runway (forced) for video generation');
        try { return await this.generateVideoWithRunway(key, options, onProgress); }
        catch (err: any) { this.logger.error(`Runway失败: ${err.message}`); }
      } else { this.logger.warn('Runway Key 未配置'); }
    }

    // Auto mode (default priority chain: Agnes → 百炼 → 火山 → Runway → 智谱)
    // 2026-10-21 全站生视频模型切换：Agnes Video 2.5 Flash 提为首选（中国区端点 api.agnes-ai.cn，现价 ¥0/秒）
    const tongyiKey = await this.getApiKey('tongyi_api_key');
    const zhipuKey = await this.getApiKey('zai_api_key');
    const volcKey = await this.getApiKey('volcengine_api_key');
    const runwayKey = await this.getApiKey('runway_api_key');
    const activeVideoModels = await this.getActiveModels('video');

    const agnesKey = await this.getApiKey('agnes_api_key');
    if (agnesKey && agnesExplicitTried && activeVideoModels.some((m: any) => m.provider === 'agnes')) {
      this.logger.log('Agnes 显式路径已用完整轮创建预算，auto 二跳跳过 Agnes 直接尝试后备链');
    } else if (agnesKey && activeVideoModels.some((m: any) => m.provider === 'agnes')) {
      this.logger.log('Using Agnes Video 2.5 Flash for video generation (primary)');
      try { return await this.generateVideoWithAgnes(agnesKey, options, textPrompt, onProgress); }
      catch (err: any) { this.logger.error(`Agnes video failed: ${err.message}`); }
    }
    if (tongyiKey && !this.isProviderOnCooldown('aliyun')) {
      this.logger.log('Using 通义万相 for video generation');
      try { return await this.generateVideoWithTongyi(tongyiKey, options, textPrompt); }
      catch (err: any) { this.logger.error(`通义万相 failed: ${err.message}`); }
    }
    if (volcKey && !this.isProviderOnCooldown('volcengine') && activeVideoModels.some((m: any) => m.provider === 'volcengine')) {
      this.logger.log('Using 火山引擎 Seedance for video generation');
      try { return await this.generateVideoWithSeedance(volcKey, options, textPrompt); }
      catch (err: any) { this.logger.error(`Seedance failed: ${err.message}`); }
    }
    if (runwayKey && !this.isProviderOnCooldown('runway') && activeVideoModels.some((m: any) => m.provider === 'runway')) {
      this.logger.log('Using Runway Gen-3 for video generation');
      try { return await this.generateVideoWithRunway(runwayKey, options); }
      catch (err: any) { this.logger.error(`Runway failed: ${err.message}`); }
    }
    if (zhipuKey && !this.isProviderOnCooldown('zhipu') && activeVideoModels.some((m: any) => m.provider === 'zhipu')) {
      // Small random delay to avoid 429 rate limit
      await this.delay(Math.floor(Math.random() * 2000) + 500);
      this.logger.log('Using 智谱 CogVideoX for video generation');
      try { return await this.generateVideoWithZhipu(zhipuKey, options, textPrompt); }
      catch (err: any) {
        if (err.response?.status === 429) {
          this.logger.warn('CogVideoX rate limited (429), 等待3s重试');
          await this.delay(3000);
          try {
            return await this.generateVideoWithZhipu(zhipuKey, options, textPrompt);
          } catch (retryErr: any) {
            this.logger.error(`CogVideoX 重试失败: ${retryErr.message}`);
          }
        } else {
          this.logger.error(`CogVideoX failed: ${err.message}`);
        }
      }
    }

    throw new Error('所有视频供应商均不可用');
  }

  /** ratio → Agnes 支持的 aspect_ratio（最近匹配；缺省 16:9 与 API 默认一致） */
  private mapAgnesAspectRatio(ratio?: string): string {
    const SUPPORTED: Array<[string, number]> = [['9:16', 9 / 16], ['3:4', 3 / 4], ['1:1', 1], ['4:3', 4 / 3], ['16:9', 16 / 9], ['21:9', 21 / 9]];
    const m = ratio && ratio.match(/^(\d+):(\d+)$/);
    if (m) {
      const t = Number(m[1]) / Number(m[2]);
      let best = '16:9', diff = Infinity;
      for (const [name, v] of SUPPORTED) {
        const d = Math.abs(v - t);
        if (d < diff) { diff = d; best = name; }
      }
      return best;
    }
    return '16:9';
  }

  /**
   * Agnes Video 2.5 Flash 文生/图生视频后备（2026-09-30 文档核实，限免期 $0/s）：
   * POST /v1/videos 异步创建（响应 video_id）→ GET /agnesapi?video_id=&model_name= 轮询 status/url。
   * ⚠️ Flash 限制：size 仅 "720P"、reference 图 ≤5 张、不支持参考视频；seconds 为字符串 "4"~"12"；n=1。
   * 模式：0 图=text、1 图=keyframe（first_frame 保留真实首帧，≈i2v）、多图=reference（prompt 用 <Picture N> 引用，≈r2v）。
   * ⚠️ 媒体 URL 须公网可达 → 本地 /static/ 一律转 data URI（同 Runway 手法）。
   * ⚠️ 503 video_queue_full / 429 免费档限流是限免期常态 → 创建退避重试 4 次；轮询 429 单独退避。
   * 完成返回远端 url（generate.service.downloadToLocal 负责本地化，与其它 provider 一致）。
   */
  private async generateVideoWithAgnes(
    apiKey: string,
    options: VideoGenerationOptions,
    textPrompt?: string,
    onProgress?: (progress: number) => void,
  ): Promise<string> {
    const model = 'agnes-video-2.5-flash';
    const prompt = textPrompt || options.prompt || 'cinematic video';

    // 收集参考图：media 优先，其次 imageUrl
    const imgUrls: string[] = [];
    for (const m of options.media || []) {
      if (m && m.type === 'image' && m.url) imgUrls.push(m.url);
    }
    if (!imgUrls.length && options.imageUrl) imgUrls.push(options.imageUrl);
    const toPublic = async (u: string): Promise<string> => {
      if (u.startsWith('data:')) return u;
      const isLocal = /^https?:\/\/[^/]+\/static\//.test(u) || (!/^https?:\/\//.test(u) && !u.startsWith('data:'));
      if (isLocal) {
        try { return `data:image/jpeg;base64,${await this.imageToBase64(u)}`; }
        catch { return u; }
      }
      return u;
    };

    const rawSec = options.duration || 5;
    const seconds = String(Math.min(12, Math.max(4, Math.round(rawSec))));
    if (rawSec > 12 || rawSec < 4) {
      this.logger.warn(`Agnes seconds 由 ${rawSec}s 夹到 ${seconds}s（支持 4~12s）`);
    }
    const body: any = {
      model,
      prompt,
      seconds,
      mode: 'text',
      size: '720P',
      aspect_ratio: this.mapAgnesAspectRatio(options.ratio),
      n: 1,
    };
    if (imgUrls.length === 1) {
      body.mode = 'keyframe';
      body.first_frame = await toPublic(imgUrls[0]);
    } else if (imgUrls.length > 1) {
      body.mode = 'reference';
      body.images = await Promise.all(imgUrls.slice(0, 5).map(toPublic));
      body.prompt = `Use <Picture 1> as the content and style reference. ${prompt}`;
    }

    // 创建任务（503 队列满 / 429 限流 → 退避重试）
    // 2026-10-23 需求：一次点击最多 10 次创建尝试、成功即停（间隔 45~65s 含抖动，总窗口 ≈8 分钟，扛过限免队列拥堵波段）
    const MAX_CREATE_ATTEMPTS = 10;
    let created: any = null;
    for (let attempt = 1; attempt <= MAX_CREATE_ATTEMPTS; attempt++) {
      try {
        const res = await axios.post(
          'https://api.agnes-ai.cn/v1/videos',
          body,
          { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 30000 },
        );
        created = res.data;
        break;
      } catch (err: any) {
        const status = err.response?.status;
        const msg = err.response?.data?.error?.message || err.response?.data?.message || err.message;
        if ((status === 503 || status === 429) && attempt < MAX_CREATE_ATTEMPTS) {
          // 实测（2026-09-30 长探针）：免费档创建限流 ≈2 次/分钟（25s 间隔必撞每 3 次 429）→ 45s 基准退避；
          // +0~20s 抖动防多任务同秒互撞 429（2026-10-23 三单并发探针：同秒创建 1 成 2 败）
          const wait = 45 + Math.floor(Math.random() * 21);
          onProgress?.(Math.min(4, attempt)); // 创建重试期给前端可见进度（1→4，创建成功后 5 起步）
          this.logger.warn(`Agnes video create ${status} (attempt ${attempt}/${MAX_CREATE_ATTEMPTS}): ${msg} → ${wait}s 后重试`);
          await this.delay(wait * 1000);
          continue;
        }
        throw new Error(`Agnes video 创建失败(HTTP ${status}): ${msg}`);
      }
    }
    if (!created) throw new Error(`Agnes video 创建失败：队列持续拥堵（${MAX_CREATE_ATTEMPTS} 次尝试用尽）`);
    const vid = created.video_id || created.id;
    if (!vid) throw new Error(`Agnes video 创建响应缺少 video_id: ${JSON.stringify(created).slice(0, 200)}`);
    this.logger.log(`Agnes video task created: ${vid} mode=${body.mode} ${seconds}s ${body.aspect_ratio}`);

    // 轮询（6s 间隔，最多 20 分钟；12s 长片远端渲染可超 10 分钟——#116 实测教训；免费档限流 ≈2 次/分钟 → 429 单独退避 20s）
    onProgress?.(5);
    const t0 = Date.now();
    for (let i = 0; i < 200; i++) {
      await this.delay(6000);
      let pj: any = null;
      try {
        const pr = await axios.get('https://api.agnes-ai.cn/agnesapi', {
          params: { video_id: vid, model_name: model },
          headers: { Authorization: `Bearer ${apiKey}` },
          timeout: 30000,
        });
        pj = pr.data;
      } catch (err: any) {
        if (err.response?.status === 429) { this.logger.warn('Agnes video poll 429，退避 20s'); await this.delay(20000); }
        else this.logger.warn(`Agnes video poll failed: ${err.message}`);
        continue;
      }
      if (typeof pj.progress === 'number') onProgress?.(Math.min(95, Math.round(5 + pj.progress * 0.9)));
      if (pj.status === 'completed') {
        if (!pj.url) {
          this.logModelUsage(model, prompt, false, 'completed 但缺少 url');
          throw new Error('Agnes video completed 但响应缺少 url');
        }
        onProgress?.(96);
        this.logger.log(`Agnes video ${vid} completed in ${Math.round((Date.now() - t0) / 1000)}s → ${String(pj.url).slice(0, 120)}`);
        this.logModelUsage(model, prompt, true);
        return pj.url;
      }
      if (pj.status === 'failed') {
        const em = pj.error?.message || JSON.stringify(pj.error);
        this.logModelUsage(model, prompt, false, em);
        throw new Error(`Agnes video 生成失败: ${em}`);
      }
    }
    this.logModelUsage(model, prompt, false, 'poll timeout');
    throw new Error('Agnes video 轮询超时（20 分钟）');
  }

  /** Generate video using 通义万相 (Aliyun Bailian) — async task-based API */
  private async generateVideoWithTongyi(
    apiKey: string,
    options: VideoGenerationOptions,
    textPrompt?: string,
    downgradeDepth = 0,
    onProgress?: (progress: number) => void,
  ): Promise<string> {
    const prompt = textPrompt || options.prompt || 'cinematic video';
    this.logger.log(`通义万相 video prompt: ${prompt.slice(0, 120)}...`);

    const targetModel = options.model || 'wan3.0-video-prime';
    if (targetModel.startsWith('wan3.0')) {
      const quota = await this.getQuotaStatus();
      const info = quota[targetModel];
      if (info && info.remaining <= 0) {
        throw new Error(`🚫 ${targetModel} 免费额度已用完（${info.total}/${info.total}），请等待额度重置或联系管理员充值`);
      }
      if (info && info.remaining <= WAN3_QUOTA_WARN_THRESHOLD) {
        this.logger.warn(`[quota] ⚠️ ${targetModel} 额度不足: 仅剩 ${info.remaining} 次`);
      }
    }

    if (options.model) {
      const dbModels = await this.getActiveModels('video');
      const dbModel = dbModels.find((m: any) => m.model_id === options.model);
      if (dbModel) {
        const errs = this.validateModelParams(dbModel, options);
        if (errs.length) throw new Error(errs.join('; '));
      }
    }

    const modelsToTry = options.model ? [options.model] : await this.getTongyiVideoModels(options.videoType);
    let lastError: any;
    const dbModelMap = new Map<string, any>();
    const dbModels = await this.getActiveModels('video', options.videoType);
    for (const m of dbModels) dbModelMap.set(m.model_id, m);
    
    const hasMedia = !!(options.media?.length || options.imageUrl);
    
    // 不再预先按时长过滤模型，因为循环内的自适应逻辑（adapt duration to model range）
    // 会正确处理时长不匹配的情况。预过滤会导致本可以自适应调整的模型被错误跳过。
    let filteredModels = [...modelsToTry];
    
    // 按 I2V/R2V/T2V 分类重新排序（优先匹配用户输入类型）
    if (hasMedia) {
      const i2v = filteredModels.filter(m => m.includes('-i2v'));
      const r2v = filteredModels.filter(m => m.includes('-r2v'));
      if ((options.media?.length ?? 0) > 1) {
        filteredModels.splice(0, filteredModels.length, ...r2v, ...i2v);
      } else {
        filteredModels.splice(0, filteredModels.length, ...i2v, ...r2v);
      }
      this.logger.log(`Has ${options.media?.length || 0} media items, will try I2V/R2V models first`);
    } else {
      filteredModels.splice(0, filteredModels.length, ...filteredModels.filter(m => !m.includes('-i2v') && !m.includes('-r2v')));
      this.logger.log(`No media, will try T2V models only`);
    }
    const perfectMatch: string[] = [];
    const partialMatch: string[] = [];
    const needAdapt: string[] = [];
    for (const model of filteredModels) {
      const dbModel = dbModelMap.get(model);
      if (!dbModel) {
        needAdapt.push(model);
        continue;
      }
      let durationOk = true;
      let ratioOk = true;
      const isTurbo = model.includes('turbo');
      if (options.duration && dbModel.min_duration && dbModel.max_duration) {
        if (options.duration < dbModel.min_duration || options.duration > dbModel.max_duration) {
          durationOk = false;
        }
      }
      if (options.ratio && dbModel.supported_ratios) {
        try {
          const supportedRatios = JSON.parse(dbModel.supported_ratios);
          if (!supportedRatios.includes(options.ratio)) ratioOk = false;
        } catch { }
      }
      if (durationOk && ratioOk && !isTurbo) {
        perfectMatch.push(model);
      } else if ((durationOk && ratioOk) || (durationOk && !ratioOk) || (!durationOk && ratioOk)) {
        partialMatch.push(model);
      } else {
        needAdapt.push(model);
      }
    }
    if (perfectMatch.length > 0) {
      filteredModels = [...perfectMatch, ...partialMatch, ...needAdapt];
      this.logger.log(`模型重排序: ${perfectMatch.length} 完美匹配, ${partialMatch.length} 部分匹配, ${needAdapt.length} 需适配`);
    }
    for (const model of filteredModels) {
      let lastInput: any = null;
      let lastParams: any = null;
      try {
        this.logger.log(`Trying 通义万相 model: ${model}`);

        // 动态调整参数以适配模型能力
        let adaptedOptions = { ...options };
        const dbModel = dbModelMap.get(model);
        if (dbModel) {
          // 自动调整时长到模型支持的范围
          if (adaptedOptions.duration && dbModel.min_duration && dbModel.max_duration) {
            if (adaptedOptions.duration < dbModel.min_duration) {
              this.logger.warn(`时长 ${adaptedOptions.duration}s 小于 ${model} 最小 ${dbModel.min_duration}s，调整为 ${dbModel.min_duration}s`);
              adaptedOptions.duration = dbModel.min_duration;
            } else if (adaptedOptions.duration > dbModel.max_duration) {
              this.logger.warn(`时长 ${adaptedOptions.duration}s 超过 ${model} 最大 ${dbModel.max_duration}s，调整为 ${dbModel.max_duration}s`);
              adaptedOptions.duration = dbModel.max_duration;
            }
          }
          
          // 自动调整比例到模型支持的范围（优先保留当前比例）
          if (adaptedOptions.ratio && dbModel.supported_ratios) {
            const supportedRatios = JSON.parse(dbModel.supported_ratios);
            if (!supportedRatios.includes(adaptedOptions.ratio)) {
              const userIsVertical = adaptedOptions.ratio === '9:16' || adaptedOptions.ratio === '3:4';
              const verticalRatios = supportedRatios.filter((r: string) => r === '9:16' || r === '3:4');
              const horizontalRatios = supportedRatios.filter((r: string) => r === '16:9' || r === '4:3');
              const fallback = userIsVertical
                ? (verticalRatios[0] || supportedRatios[0])
                : (horizontalRatios[0] || supportedRatios[0]);
              this.logger.warn(`比例 ${adaptedOptions.ratio} 不被 ${model} 支持，调整为 ${fallback}`);
              adaptedOptions.ratio = fallback;
            }
          }
          
          // 自动调整分辨率到模型支持的范围（大小写不敏感比较）
          if (adaptedOptions.resolution && dbModel.supported_resolutions) {
            const supportedResolutions = JSON.parse(dbModel.supported_resolutions);
            const lowerRes = adaptedOptions.resolution.toLowerCase();
            const matched = supportedResolutions.find((r: string) => r.toLowerCase() === lowerRes);
            if (!matched) {
              this.logger.warn(`分辨率 ${adaptedOptions.resolution} 不被 ${model} 支持，调整为 ${supportedResolutions[0]}`);
              adaptedOptions.resolution = supportedResolutions[0];
            } else {
              // 使用数据库中的正确格式（大写）
              adaptedOptions.resolution = matched;
            }
          }
          
          // 再次验证调整后的参数
          const valErrs = this.validateModelParams(dbModel, adaptedOptions);
          if (valErrs.length) {
            this.logger.warn(`通义万相 model ${model} 仍不兼容: ${valErrs.join('; ')}`);
            continue;
          }
        }

        // Determine model type and handle media accordingly
        const isT2V = !model.includes('-i2v') && !model.includes('-r2v');
        const isI2V = model.includes('-i2v');
        const isR2V = model.includes('-r2v');

        if ((isI2V || isR2V) && !hasMedia) {
          this.logger.warn(`Skipping ${model} — no input image/reference provided`);
          continue;
        }

        const input: any = { prompt };
        if (options.style === 'realistic') {
          input.negative_prompt = '动画,动漫,二次元,anime,cartoon,illustration,手绘,cel shade,赛璐珞,绘画感';
        } else if (options.style === 'anime') {
          input.negative_prompt = '真人实拍,photorealistic,真实照片,写实';
        }

        // Build media input based on model type
        if (hasMedia && !isT2V) {
          const allItems = options.media?.length ? options.media : [];
          const singleUrl = allItems.length > 0
            ? allItems[0].url
            : (options.imageUrl || '');
          const isWan26 = /wan2\.6/.test(model);
          // Convert local /static/ files (incl. full http://localhost:3000/static/... URLs)
          // to base64 so the cloud provider can read them. Keeps remote URLs as-is.
          const toBase64 = (url: string) => {
            if (!url.startsWith('/static/')) {
              const m = url.match(/^https?:\/\/[^/]+\/static\/(.+)$/);
              if (!m) return url; // remote public URL — provider can access it
              url = `/static/${m[1]}`;
            }
            try {
              const ext = path.extname(url).toLowerCase();
              const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
              const localPath = resolveSafeStaticPath(url);
              if (!localPath || !fs.existsSync(localPath)) {
                this.logger.warn(`File not found for base64 conversion: ${url}`);
                return url;
              }
              const b64 = fs.readFileSync(localPath).toString('base64');
              return `data:${mime};base64,${b64}`;
            } catch (err: any) {
              this.logger.warn(`Failed to convert to base64: ${err.message}`);
              return url;
            }
          };
          // Cap R2V reference count: wan2.6 requires <5, others typically <=5
          const maxR2VRefs = isR2V ? (isWan26 ? 4 : 5) : 1;
          const r2vItems = allItems.slice(0, maxR2VRefs);

          if (isI2V) {
            // I2V — single reference image
            // 老版本模型 (wan2.0-2.5, wanx2.1, happyhorse) 需要 img_url 格式
            // wan2.6 需要 reference_url 格式
            // 新版本模型 (wan2.7+) 需要 media 格式
            const needsImgUrl = /wan2\.[0-5]/.test(model) || model.startsWith('wanx') || model.startsWith('happyhorse');
            
            if (needsImgUrl) {
              input.img_url = toBase64(singleUrl);
              this.logger.log(`${model} using img_url format (old API)`);
            } else if (isWan26) {
              // wan2.6 系列需要 reference_url 格式
              input.reference_url = toBase64(singleUrl);
              this.logger.log(`${model} using reference_url format (wan2.6 API)`);
            } else {
              // wan2.7+ 使用 media 格式 (first_frame 类型)
              input.media = [{ type: 'first_frame', url: toBase64(singleUrl) }];
              this.logger.log(`${model} using media format with first_frame type (new API)`);
            }
          } else if (isR2V) {
            // R2V — multiple reference images
            // 老版本模型需要 img_urls 格式
            // wan2.6 需要 reference_urls 格式
            // 新版本 (wan2.7+) 需要 media 格式
            const needsImgUrl = /wan2\.[0-5]/.test(model) || model.startsWith('wanx') || model.startsWith('happyhorse');
            if (r2vItems.length < allItems.length) {
              this.logger.warn(`${model} 参考图 ${allItems.length} 张超过上限 ${maxR2VRefs}，截取前 ${r2vItems.length} 张`);
            }
            
            if (needsImgUrl) {
              input.img_urls = r2vItems.map(m => toBase64(m.url));
              this.logger.log(`${model} using img_urls format (old API)`);
            } else if (isWan26) {
              // wan2.6 系列需要 reference_urls 格式
              input.reference_urls = r2vItems.map(m => toBase64(m.url));
              this.logger.log(`${model} using reference_urls format (wan2.6 API)`);
            } else {
              input.media = r2vItems.map(m => ({ type: 'reference_image', url: toBase64(m.url) }));
              this.logger.log(`${model} using media format with reference_image type (new API)`);
            }
          }
        }

        const res = adaptedOptions.resolution || '720p';
        const duration = Math.round(adaptedOptions.duration || 5);
        const ratio = adaptedOptions.ratio || '9:16';
        
        // 根据模型类型决定参数格式
        // wan2.7+ I2V: 不需要 ratio，比例由输入素材决定
        // wan2.7+ R2V/T2V/videoedit: 需要 ratio 参数
        // 其他模型: 需要 ratio 参数
        const isWan27I2V = /wan2\.[7-9].*-i2v/.test(model);
        
        const params: any = {
              resolution: res.toUpperCase(),
              prompt_extend: true,
              watermark: false,
            };
            
        if (isWan27I2V) {
          // wan2.7+ I2V 不需要 ratio 参数，比例由输入素材决定
          this.logger.log(`${model} using wan2.7+ I2V API (no ratio, ratio from input)`);
        } else {
          // wan2.7+ R2V/T2V/videoedit 以及其他模型需要 ratio 参数
          params.ratio = ratio;
          this.logger.log(`${model} using ratio=${ratio}`);
        }
            
        if (!model.includes('turbo')) {
          params.duration = duration;
        } else {
          // Turbo 模型有固定时长
          this.logger.log(`Turbo 模型 ${model} 使用固定时长，忽略自定义 ${duration}s`);
        }
        this.logger.log(`模型 ${model} 参数: resolution=${res}, duration=${duration}, ratio=${ratio}`);
            
            // 调试日志：显示传递给模型的完整输入
            this.logger.log(`[DEBUG] ${model} input keys: ${Object.keys(input).join(', ')}`);
            this.logger.log(`[DEBUG] ${model} prompt (first 200): ${(input.prompt || '').slice(0, 200)}`);
            if (input.media) {
              this.logger.log(`[DEBUG] ${model} media count: ${input.media.length}, first url type: ${input.media[0]?.url?.startsWith('data:') ? 'base64' : 'url'}`);
            }
            if (input.img_url) {
              this.logger.log(`[DEBUG] ${model} img_url type: ${input.img_url.startsWith('data:') ? 'base64' : 'url'}`);
            }

            // 保存用于错误调试
            lastInput = input;
            lastParams = params;

        const submitRes = await axios.post(
          'https://dashscope.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis',
          {
            model,
            input,
            parameters: params,
          },
          {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              'X-DashScope-Async': 'enable',
            },
            timeout: 30000,
          },
        );

      const taskId = submitRes.data.output?.task_id || submitRes.data.output?.taskId;
      if (!taskId) {
        this.logger.error(`通义万相 response: ${JSON.stringify(submitRes.data)}`);
        throw new Error('No task ID returned from 通义万相');
      }

      this.logger.log(`通义万相 video task submitted: ${taskId} (model: ${model})`);

      // Poll for result via DashScope generic tasks API (up to 10 min)
      // 优化轮询策略：前30秒使用短间隔(2秒)，之后使用5秒间隔
      for (let i = 0; i < 120; i++) {
        // 动态轮询间隔：前15次(30秒)用2秒，之后用5秒
        const interval = i < 15 ? 2000 : 5000;
        await this.delay(interval);
        onProgress?.(30 + Math.min(55, i * 2));
        const pollRes = await axios.get(
          `https://dashscope.aliyuncs.com/api/v1/tasks/${taskId}`,
          {
            headers: { Authorization: `Bearer ${apiKey}` },
            timeout: 15000,
          },
        );
        const status = pollRes.data.output?.task_status || pollRes.data.status;
        if (status === 'SUCCEEDED' || status === 'succeeded') {
          const videoUrl = pollRes.data.output?.video_url;
          if (videoUrl) {
            this.logger.log(`通义万相 video ready: ${videoUrl.slice(0, 80)}...`);
            if (model.startsWith('wan3.0')) {
              this.trackQuotaUsage(model).catch(() => { });
            }
            return videoUrl;
          }
        }
        if (status === 'FAILED' || status === 'failed') {
          const msg = pollRes.data.output?.message || 'unknown';
          this.logger.error(`通义万相 ${model} task failed: ${msg}`);
          const lowerMsg = msg.toLowerCase();
          if (lowerMsg.includes('sensitive') || lowerMsg.includes('policy') || lowerMsg.includes('illegal') || lowerMsg.includes('violate') || lowerMsg.includes('security')) {
            throw new Error(`提示词未通过内容安全审核，请避免使用真实公众人物姓名，改用角色描述（如"穿着红金战甲的超级英雄"）`);
          }
          throw new Error(`通义万相 video task failed: ${msg}`);
        }
        if (i % 6 === 0) {
          this.logger.log(`通义万相 ${model} task ${taskId}: ${status} (${i * 5}s)`);
        }
      }
      throw new Error(`通义万相 ${model} task timed out`);
    } catch (err: any) {
      lastError = err;
      const data = err.response?.data;
      const errBody = data?.error?.message || data?.message || err.message || '';
      const errCode = err.response?.status;
      // 记录完整的错误响应，方便调试
      this.logger.warn(`通义万相 model ${model} failed: [${errCode}] ${errBody}`);
      if (data) {
        this.logger.error(`[DEBUG] ${model} error response: ${JSON.stringify(data).slice(0, 500)}`);
      }
      if (lastInput && lastParams) {
        this.logger.error(`[DEBUG] ${model} request body: ${JSON.stringify({ model, input: lastInput, parameters: lastParams }).slice(0, 500)}`);
      }

      // B: 权限类错误 → key 无此模型权限，整 provider 判死
      if (errCode === 403) {
        const lower = errBody.toLowerCase();
        if (lower.includes('permission') || lower.includes('not authorized') || lower.includes('access denied') || lower.includes('no permission')) {
          this.cooldownProvider('aliyun', 30000); // 冷却30秒
          throw new Error(`通义万相 key 无视频模型权限 (${model})`);
        }
        // 403 但不是权限错误（可能是配额或其他问题），继续尝试其他模型
        this.logger.warn(`403 error for ${model} (not permission-related), trying next model...`);
      }
      
      // C: 配额耗尽错误 → 跳过这个模型，继续尝试其他模型
      if (errCode === 429 || errCode === 402) {
        const lower = errBody.toLowerCase();
        if (lower.includes('quota') || lower.includes('exhausted') || lower.includes('rate limit') || lower.includes('free tier')) {
          this.logger.warn(`Model ${model} quota exhausted, trying next model...`);
          continue;
        }
      }
      
      // 所有其他错误（格式不匹配、任务失败等）→ 跳过，试下一个模型
      continue;
    }
    }

    // 所有通义万相模型都失败了，尝试降级策略（递归复用主循环，确保格式/数量/参数适配一致）
    this.logger.error(`All 通义万相 models failed. Last error: ${lastError?.message}`);

    // 降级策略1: 如果是 R2V 模式（多图），回退到 I2V 模式（只用第一张图）
    if (downgradeDepth < 1 && options.media && options.media.length > 1) {
      this.logger.warn('R2V 所有模型失败，降级到 I2V 模式（仅使用第一张图片）');
      try {
        return await this.generateVideoWithTongyi(
          apiKey,
          { ...options, media: [options.media[0]] },
          textPrompt,
          downgradeDepth + 1,
          onProgress,
        );
      } catch (err: any) {
        this.logger.warn(`I2V 降级也失败: ${err.message}`);
      }
    }

    // 降级策略2: 回退到 T2V 模式（不使用图片）
    if (downgradeDepth < 2 && options.media && options.media.length > 0) {
      this.logger.warn('I2V 降级也失败，回退到 T2V 模式（纯文字生成视频）');
      try {
        return await this.generateVideoWithTongyi(
          apiKey,
          { ...options, media: undefined },
          textPrompt,
          downgradeDepth + 1,
          onProgress,
        );
      } catch (err: any) {
        this.logger.warn(`T2V 降级也失败: ${err.message}`);
      }
    }

    // 所有降级策略都失败了
    throw lastError || new Error('All 通义万相 models and fallback strategies failed');
  }

  /** Generate a placeholder video locally using FFmpeg (public for fallback use) */
  async generatePlaceholderVideo(options: VideoGenerationOptions): Promise<string> {
    const outputDir = path.resolve(process.cwd(), 'output');
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, `placeholder_video_${Date.now()}.mp4`);
    const dur = options.duration || 5;
    const ratio = options.ratio || '9:16';
    const [w, h] = this.resolveVideoDimensions(options.resolution || '720p', ratio);
    const resStr = `${w}x${h}`;

    try {
      // If imageUrl is a local file, use it; otherwise generate test pattern
      const safeImg = options.imageUrl ? resolveSafeStaticPath(options.imageUrl) : null;
      if (safeImg && fs.existsSync(safeImg)) {
        await execFileAsyncP(
          'ffmpeg',
          ['-y', '-loop', '1', '-i', safeImg, '-t', String(dur), '-r', '24', '-vf', `scale=${resStr}`,
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p', outputPath],
          { timeout: 15000 },
        );
        this.logger.log(`Placeholder video created from image (${resStr}, ${dur}s): ${outputPath}`);
        return outputPath;
      } else {
        // Generate test pattern video
        await execFileAsyncP(
          'ffmpeg',
          ['-y', '-f', 'lavfi', '-i', `testsrc=duration=${dur}:size=${resStr}:rate=24`,
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p', outputPath],
          { timeout: 15000 },
        );
        this.logger.log(`Placeholder test-pattern video created (${resStr}, ${dur}s): ${outputPath}`);
        return outputPath;
      }
    } catch (err: any) {
      // Emit a proper fallback — never return empty string
      this.logger.error(`Placeholder video generation failed: ${err.message}, trying emergency fallback...`);
      return this.generateEmergencyPlaceholder(options.resolution || '720p', options.duration || 5, ratio);
    }
  }

  /**
   * Emergency fallback: generate a bare-minimum video when everything else fails.
   * Uses the simplest possible ffmpeg command to guarantee a valid output file.
   */
  async generateEmergencyPlaceholder(resolution: string, duration: number, ratio?: string): Promise<string> {
    const outputDir = path.resolve(process.cwd(), 'output');
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, `emergency_${Date.now()}.mp4`);

    const [width, height] = this.resolveVideoDimensions(resolution, ratio || '9:16');

    try {
      // Generate a colored test card with text — very simple, very reliable
      await execFileAsyncP(
          'ffmpeg',
          ['-y', '-f', 'lavfi', '-i', `color=c=0x7C3AED:s=${width}x${height}:d=${duration}:r=24`,
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p', outputPath],
          { timeout: 15000 },
        );
      this.logger.log(`Emergency placeholder created: ${outputPath}`);
      return outputPath;
    } catch (err: any) {
      // Absolute last resort — create a minimal valid mp4 via ffmpeg's most basic command
      this.logger.error(`Emergency placeholder failed: ${err.message}`);
      try {
        await execFileAsyncP(
          'ffmpeg',
          ['-y', '-f', 'lavfi', '-i', 'color=c=0x000000:s=320x240:d=1:r=1',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '35', outputPath],
          { timeout: 10000 },
        );
        return outputPath;
      } catch {
        // If even this fails, return a path that at least ends with .mp4
        // (the caller should still check fs.existsSync)
        this.logger.error(`ALL placeholder generation failed!`);
        return outputPath;
      }
    }
  }

  /** Get Seedance model IDs from DB or fallback to hardcoded defaults */
  private async getSeedanceModels(): Promise<string[]> {
    const models = await this.getActiveModels('video');
    const seedanceModels = models.filter((m: any) => m.provider === 'volcengine');
    if (seedanceModels.length) return seedanceModels.map((m: any) => m.model_id);
    return [
      'ep-20260715152154-4kc87',
      'ep-20260715152610-7hnr7',
    ];
  }

  /** Get Tongyi video model IDs from DB or fallback to hardcoded defaults */
  private async getTongyiVideoModels(videoType?: 'i2v' | 't2v' | 'r2v'): Promise<string[]> {
    if (videoType) {
      const models = await this.getActiveModels('video', videoType);
      const tongyiModels = models.filter((m: any) => m.provider === 'aliyun');
      if (tongyiModels.length) return tongyiModels.map((m: any) => m.model_id);
      const fallback: Record<string, string[]> = {
        'i2v': ['wan3.0-video-prime', 'wan3.0-video'],
        't2v': ['wan3.0-video-prime', 'wan3.0-video'],
        'r2v': ['wan3.0-video-prime', 'wan3.0-video'],
      };
      return fallback[videoType] || [];
    }
    const models = await this.getActiveModels('video');
    const tongyiModels = models.filter((m: any) => m.provider === 'aliyun');
    if (tongyiModels.length) return tongyiModels.map((m: any) => m.model_id);
    return [
      'wan3.0-video-prime', 'wan3.0-video',
    ];
  }

  /** Base URL for content generation tasks API */
  private readonly CONTENT_TASKS_URL = 'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks';

  /** Generate video using 火山引擎 Seedance via the content generation tasks API */
  private async generateVideoWithSeedance(
    apiKey: string,
    options: VideoGenerationOptions,
    textPrompt?: string,
    onProgress?: (progress: number) => void,
  ): Promise<string> {
    // Build the content array (text prompt + optional reference image)
    const contentItems: any[] = [];
    const prompt = textPrompt || options.prompt || 'cinematic video, smooth motion, high quality';

    // Add text prompt
    contentItems.push({ type: 'text', text: prompt });

    // If we have an image, add it as first_frame reference
    if (options.imageUrl) {
      if (options.imageUrl.startsWith('data:')) {
        contentItems.push({
          type: 'image_url',
          image_url: { url: options.imageUrl },
          role: 'first_frame',
        });
      } else if (options.imageUrl.startsWith('http')) {
        // Convert localhost/static URLs to base64 (cloud can't reach localhost),
        // keep remote public URLs as-is
        try {
          const m = options.imageUrl.match(/^https?:\/\/[^/]+\/static\/(.+)$/);
          if (m) {
            const b64 = await this.imageToBase64(`/static/${m[1]}`);
            contentItems.push({
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${b64}` },
              role: 'first_frame',
            });
          } else {
            contentItems.push({ type: 'image_url', image_url: { url: options.imageUrl }, role: 'first_frame' });
          }
        } catch (err: any) {
          this.logger.warn(`Seedance image base64 conversion failed: ${err.message}, falling back to raw URL`);
          contentItems.push({ type: 'image_url', image_url: { url: options.imageUrl }, role: 'first_frame' });
        }
      } else {
        // Read local file and encode as base64 data URI
        const safePath = resolveSafeStaticPath(options.imageUrl);
        if (!safePath || !fs.existsSync(safePath)) {
          this.logger.warn(`Seedance image path rejected or missing: ${options.imageUrl}`);
        } else {
          const imgBuffer = fs.readFileSync(safePath);
          const ext = path.extname(safePath).toLowerCase();
          const mimeTypes: Record<string, string> = {
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.webp': 'image/webp',
            '.bmp': 'image/bmp',
          };
          const mime = mimeTypes[ext] || 'image/png';
          const dataUri = `data:${mime};base64,${imgBuffer.toString('base64')}`;
          contentItems.push({
            type: 'image_url',
            image_url: { url: dataUri },
            role: 'first_frame',
          });
        }
      }
    }

    // Build parameters
    const seedanceResolution = options.resolution || '720p';
    const parameters: any = {
      resolution: seedanceResolution,
      ratio: options.ratio || '9:16',
      duration: options.duration || 5,
      watermark: false,
    };

    // Validate params against selected model if specified
    if (options.model) {
      const allModels = await this.getSeedanceModels();
      const matched = allModels.find((m: string) => m === options.model);
      if (matched) {
        const dbModels = await this.getActiveModels('video');
        const dbModel = dbModels.find((m: any) => m.model_id === options.model);
        if (dbModel) {
          const errs = this.validateModelParams(dbModel, options);
          if (errs.length) throw new Error(errs.join('; '));
        }
      }
    }

    // Try models — either the specified one or the full priority chain from DB
    const modelsToTry = options.model ? [options.model] : await this.getSeedanceModels();
    let lastError: any;
    for (const model of modelsToTry) {
      try {
        this.logger.log(`Trying Seedance model: ${model}`);

        // Submit the generation task
        const submitRes = await axios.post(
          this.CONTENT_TASKS_URL,
          { model, content: contentItems, parameters },
          {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            timeout: 30000,
          },
        );

        const taskId = submitRes.data.id;
        if (!taskId) {
          this.logger.warn(`Seedance ${model}: no task ID returned`);
          continue;
        }
        this.logger.log(`Seedance task submitted: ${taskId} (model: ${model})`);

        // Poll for result
        const videoUrl = await this.pollSeedanceTask(apiKey, taskId, model, onProgress);
        if (videoUrl) {
          this.logger.log(`Seedance video ready: ${videoUrl.slice(0, 100)}...`);
          return videoUrl;
        }

        this.logger.warn(`Seedance ${model}: task completed but no video URL`);
      } catch (err: any) {
        lastError = err;
        const errMsg = err.response?.data?.error?.message || err.message;
        const errCode = err.response?.data?.error?.code || '';

        this.logger.warn(`Seedance model ${model} failed: [${errCode}] ${errMsg}`);

        // If model not activated, try next one
        if (errMsg.includes('not activated') || errMsg.includes('ModelNotOpen') || errCode === 'ModelNotOpen') {
          continue;
        }
        // If model doesn't support this endpoint, try next
        if (errMsg.includes('only supported by certain models') || errCode === 'InvalidParameter') {
          continue;
        }
        // For other errors (auth, network, etc.), stop trying
        throw err;
      }
    }

    // All models failed
    this.logger.error(`All Seedance models failed. Last error: ${lastError?.message}`);
    throw lastError || new Error('All Seedance models unavailable');
  }

  /** Poll a Seedance content generation task until completion */
  private async pollSeedanceTask(
    apiKey: string,
    taskId: string,
    model: string,
    onProgress?: (progress: number) => void,
  ): Promise<string | null> {
    const pollUrl = `${this.CONTENT_TASKS_URL}/${taskId}`;
    let attempts = 0;
    const maxAttempts = 120; // 10 minutes with dynamic intervals

    while (attempts < maxAttempts) {
      // 动态轮询间隔：前15次(30秒)用2秒，之后用5秒
      const interval = attempts < 15 ? 2000 : 5000;
      await this.delay(interval);
      attempts++;
      onProgress?.(30 + Math.min(55, attempts * 2));

      try {
        const pollRes = await axios.get(pollUrl, {
          headers: { Authorization: `Bearer ${apiKey}` },
          timeout: 15000,
        });

        const status = pollRes.data.status;
        if (attempts === 1 || attempts % 6 === 0) {
          this.logger.log(`Seedance ${model} task ${taskId}: ${status} (${attempts * (attempts < 15 ? 2 : 5)}s elapsed)`);
        }

        if (status === 'succeeded') {
          // The video URL is in content.video_url
          const videoUrl = pollRes.data.content?.video_url;
          if (videoUrl) {
            return videoUrl;
          }
          // Also try alternative locations
          return pollRes.data.output?.video_url || pollRes.data.video_url || null;
        }

        if (status === 'failed' || status === 'cancelled' || status === 'expired') {
          const errorMsg = pollRes.data.error?.message || pollRes.data.error || status;
          this.logger.error(`Seedance task ${taskId} ${status}: ${errorMsg}`);
          return null;
        }

        // submitted / queued / running → continue polling
      } catch (pollErr: any) {
        this.logger.warn(`Poll error for task ${taskId}: ${pollErr.message}`);
        // Continue polling on transient errors
      }
    }

    this.logger.error(`Seedance task ${taskId} timed out after ${maxAttempts * 5}s`);
    return null;
  }

  /** Generate video using 智谱 CogVideoX — async task-based API */
  private async generateVideoWithZhipu(
    apiKey: string,
    options: VideoGenerationOptions,
    textPrompt?: string,
    onProgress?: (progress: number) => void,
  ): Promise<string> {
    const prompt = textPrompt || options.prompt || '';
    try {
      // Convert localhost/static URLs to data URI (cloud can't reach localhost)
      let imageUrl: string | undefined;
      if (options.imageUrl) {
        const m = options.imageUrl.match(/^https?:\/\/[^/]+\/static\/(.+)$/);
        if (m) {
          try {
            const b64 = await this.imageToBase64(`/static/${m[1]}`);
            imageUrl = `data:image/jpeg;base64,${b64}`;
          } catch { imageUrl = options.imageUrl; }
        } else if (options.imageUrl.startsWith('/static/') || (!options.imageUrl.startsWith('http') && !options.imageUrl.startsWith('data:'))) {
          try {
            const b64 = await this.imageToBase64(options.imageUrl);
            imageUrl = `data:image/jpeg;base64,${b64}`;
          } catch { imageUrl = options.imageUrl; }
        } else {
          imageUrl = options.imageUrl;
        }
      }
      const response = await axios.post(
        'https://api.z.ai/api/paas/v4/videos/generations',
        {
          model: 'cogvideox-3',
          prompt,
          image_url: imageUrl || undefined,
          quality: 'quality',
          with_audio: true,
          size: (options.resolution || '720p').toUpperCase().replace('P', ''),
          fps: 30,
        },
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 30000,
        },
      );
      const taskId = response.data?.id;
      if (!taskId) {
        return '';
      }
      for (let i = 0; i < 60; i++) {
        const interval = i < 10 ? 2000 : 5000;
        await this.delay(interval);
        onProgress?.(30 + Math.min(55, i * 2));
        const pollRes = await axios.get(
          `https://api.z.ai/api/paas/v4/async-result/${taskId}`,
          {
            headers: { Authorization: `Bearer ${apiKey}` },
            timeout: 15000,
          },
        );
        const status = pollRes.data?.task_status;
        if (status === 'SUCCESS') {
          return pollRes.data?.video_result?.[0]?.url || '';
        }
        if (status === 'FAIL') {
          throw new Error(`CogVideoX task failed: ${pollRes.data?.message || 'unknown'}`);
        }
      }
      throw new Error('CogVideoX task timed out');
    } catch (err: any) {
      this.logger.error(`CogVideoX generation failed: ${err.message}`);
      throw err;
    }
  }

  /** Generate video using Runway Gen-3 */
  private async generateVideoWithRunway(
    apiKey: string,
    options: VideoGenerationOptions,
    onProgress?: (progress: number) => void,
  ): Promise<string> {
    try {
      // Convert localhost/static URLs to data URI (cloud can't reach localhost)
      let imageUrl: string | undefined;
      if (options.imageUrl) {
        const m = options.imageUrl.match(/^https?:\/\/[^/]+\/static\/(.+)$/);
        if (m) {
          try {
            const b64 = await this.imageToBase64(`/static/${m[1]}`);
            imageUrl = `data:image/jpeg;base64,${b64}`;
          } catch { imageUrl = options.imageUrl; }
        } else if (options.imageUrl.startsWith('/static/') || (!options.imageUrl.startsWith('http') && !options.imageUrl.startsWith('data:'))) {
          try {
            const b64 = await this.imageToBase64(options.imageUrl);
            imageUrl = `data:image/jpeg;base64,${b64}`;
          } catch { imageUrl = options.imageUrl; }
        } else {
          imageUrl = options.imageUrl;
        }
      }

      // Step 1: Create the task
      const createRes = await axios.post(
        'https://api.runwayml.com/v1/tasks',
        {
          model: 'gen3',
          input: {
            image_url: imageUrl,
            prompt: options.prompt || 'A cinematic anime scene',
            duration: options.duration || 4,
            ratio: options.ratio || '9:16',
          },
        },
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 30000,
        },
      );

      const taskId = createRes.data.id;

      // Step 2: Poll until complete
      let attempts = 0;
      while (attempts < 60) {
        const pollRes = await axios.get(
          `https://api.runwayml.com/v1/tasks/${taskId}`,
          {
            headers: { Authorization: `Bearer ${apiKey}` },
            timeout: 15000,
          },
        );

        if (pollRes.data.status === 'SUCCEEDED') {
          return pollRes.data.output?.video_url || '';
        }
        if (pollRes.data.status === 'FAILED') {
          throw new Error(`Runway task failed: ${pollRes.data.error || 'unknown'}`);
        }

        const interval = attempts < 10 ? 2000 : 5000;
        await this.delay(interval);
        attempts++;
        onProgress?.(30 + Math.min(55, attempts * 2));
      }
      throw new Error('Runway task timed out');
    } catch (err: any) {
      this.logger.error(`Runway video generation failed: ${err.message}`);
      throw err;
    }
  }

  /** Generate TTS audio */
  async generateTTS(options: TTSOptions): Promise<ArrayBuffer> {
    // 1. 阿里云百炼（tongyi key 通用）
    const tongyiKey = await this.getApiKey('tongyi_api_key');
    if (tongyiKey) {
      // 1a. 星予 qwen-audio TTS（2026-10-21 接入并设为默认音色）：
      //   显式选中 xingyu，或完全未指定音色 → 走 qwen-audio（失败回退 CosyVoice）
      const resolved = this.resolveCosyVoice(options.voice);
      const qwenVoice = (resolved.model || '').startsWith('qwen-audio')
        ? resolved.voiceId || 'loongstella_v3.1'
        : (!options.voice ? 'loongstella_v3.1' : undefined);
      if (qwenVoice) {
        try {
          return await this.generateTTSWithQwenAudio(tongyiKey, options, qwenVoice);
        } catch (err: any) {
          this.logger.warn(`Qwen Audio TTS failed, falling back to CosyVoice: ${err.message}`);
        }
      }

      // 1b. CosyVoice（2026-08-12 接入，额度 10,000 次/模型）
      try {
        return await this.generateTTSWithCosyVoice(tongyiKey, options);
      } catch (err: any) {
        this.logger.warn(`CosyVoice TTS failed, trying fallback: ${err.message}`);
      }
    }

    // 2. OpenAI TTS（备选，openai_api_key / tts_api_key）
    const openaiKey = await this.getApiKey('openai_api_key');
    const ttsKey = await this.getApiKey('tts_api_key');

    const apiKey = openaiKey || ttsKey;
    if (apiKey) {
      return this.generateTTSWithOpenAI(apiKey, options);
    }

    this.logger.warn('No TTS API key configured. Returning empty audio.');
    return new ArrayBuffer(0);
  }

  /** 星予 TTS（qwen-audio-3.1-tts-flash，2026-10-21 接入）
   *  端点同为 DashScope SpeechSynthesizer；flash 系 input 用 text（tts-next 才是 text_prompt）
   *  契约依据：桌面「剪辑应用/pipeline/tools/tts_dashscope.cjs」实测 + 统一模型管线方案.md 2.3 */
  private async generateTTSWithQwenAudio(
    apiKey: string,
    options: TTSOptions,
    voiceId: string,
  ): Promise<ArrayBuffer> {
    const model = 'qwen-audio-3.1-tts-flash';
    const input: Record<string, any> = {
      format: 'mp3',
      sample_rate: 24000,
      voice: voiceId,
      text: (options.text || '').slice(0, 2000),
    };
    if (options.speed && Math.abs(options.speed - 1) > 0.01) input.rate = options.speed;
    this.logger.log(`Qwen Audio TTS: model=${model} voice=${voiceId} text=${(options.text || '').slice(0, 50)}...`);

    try {
      const res = await axios.post(
        'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
        { model, input },
        {
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          timeout: 120000,
        },
      );
      const audioUrl = res.data.output?.audio?.url;
      if (!audioUrl) {
        this.logger.error(`Qwen Audio TTS response: ${JSON.stringify(res.data).slice(0, 300)}`);
        throw new Error('No audio URL returned from Qwen Audio TTS');
      }
      const audioRes = await axios.get(audioUrl, { responseType: 'arraybuffer', timeout: 60000 });
      const buf = audioRes.data as ArrayBuffer;
      this.logger.log(`Qwen Audio TTS ready: ${buf.byteLength} bytes`);
      return buf;
    } catch (err: any) {
      const body = err.response?.data?.error?.message || err.response?.data?.message || err.message || '';
      this.logger.warn(`Qwen Audio TTS failed: [${err.response?.status}] ${body}`);
      throw err;
    }
  }

  /** CosyVoice 模型降级链（额度确认见 模型与额度统计.md / 三个短板改造方案.md）
   *  注：cosyvoice-v1 不支持 HTTP 调用（仅 WebSocket），cosyvoice-v3.5-* 无系统音色（仅复刻/设计），均不列入 */
  private readonly cosyvoiceModels: Array<{ model: string; voices: Record<string, string> }> = [
    { model: 'cosyvoice-v2', voices: { male: 'longcheng_v2', female: 'longxiaochun_v2' } },
    { model: 'cosyvoice-v3-flash', voices: { male: 'longcheng_v3', female: 'longxiaochun_v3' } },
    { model: 'cosyvoice-v3-plus', voices: { male: 'longanyang', female: 'longanhuan' } },
  ];

  /** 可用音色库（2026-08-13 实测通过：cosyvoice-v2×9 / v3-flash×5 / v3-plus×2，共 16 个不同音色）
   *  id 为前端展示/调用使用的稳定标识；同 id 多模型时优先 v2（主模型） */
  readonly cosyvoiceVoiceCatalog: Array<{
    id: string; name: string; gender: 'male' | 'female'; style: string;
    model: string; voiceId: string;
  }> = [
    // 星予（2026-10-21 拍板：默认音色，qwen-audio TTS；契约见 docs/agnes-models.md）
    { id: 'xingyu', name: '星予', gender: 'female', style: '推荐', model: 'qwen-audio-3.1-tts-flash', voiceId: 'loongstella_v3.1' },
    { id: 'longxiaochun', name: '温柔女声', gender: 'female', style: '温柔知性', model: 'cosyvoice-v2', voiceId: 'longxiaochun_v2' },
    { id: 'longwan', name: '知性女声', gender: 'female', style: '成熟知性', model: 'cosyvoice-v2', voiceId: 'longwan_v2' },
    { id: 'longfei', name: '阳光男声', gender: 'male', style: '阳光活力', model: 'cosyvoice-v2', voiceId: 'longfei_v2' },
    { id: 'longyue', name: '少年男声', gender: 'male', style: '清亮少年', model: 'cosyvoice-v2', voiceId: 'longyue_v2' },
    { id: 'longshu', name: '大叔男声', gender: 'male', style: '浑厚大叔', model: 'cosyvoice-v2', voiceId: 'longshu_v2' },
    { id: 'longcheng', name: '沉稳男声', gender: 'male', style: '沉稳磁性', model: 'cosyvoice-v2', voiceId: 'longcheng_v2' },
    { id: 'longze', name: '磁性男声', gender: 'male', style: '磁性低音', model: 'cosyvoice-v2', voiceId: 'longze_v2' },
    { id: 'longqiang', name: '浑厚男声', gender: 'male', style: '浑厚有力', model: 'cosyvoice-v2', voiceId: 'longqiang_v2' },
    { id: 'longyuan', name: '成熟男声', gender: 'male', style: '成熟稳重', model: 'cosyvoice-v2', voiceId: 'longyuan_v2' },
    { id: 'longanyang', name: '磁性男声·PLUS', gender: 'male', style: '磁性低音', model: 'cosyvoice-v3-plus', voiceId: 'longanyang' },
    { id: 'longanhuan', name: '知性女声·PLUS', gender: 'female', style: '成熟知性', model: 'cosyvoice-v3-plus', voiceId: 'longanhuan' },
  ];

  /** 音色 id → 专属模型与音色名（找不到返回 null 走默认降级映射） */
  private resolveCosyVoice(voice: string | undefined): { model?: string; voiceId?: string } {
    if (!voice) return {};
    const hit = this.cosyvoiceVoiceCatalog.find((v) => v.id === voice.toLowerCase());
    return hit ? { model: hit.model, voiceId: hit.voiceId } : {};
  }

  /** OpenAI 音色名 → CosyVoice 音色映射（历史调用传 alloy/nova 等） */
  private mapCosyVoiceVoice(voice: string | undefined, modelVoices: Record<string, string>): string {
    if (!voice) return modelVoices.male;
    const lower = voice.toLowerCase();
    const hit = this.cosyvoiceVoiceCatalog.find((v) => v.id === lower);
    if (hit) {
      // qwen-audio（星予）音色不适用于 CosyVoice：回退该音色性别的默认男女声
      if (hit.model.startsWith('qwen-audio')) {
        return hit.gender === 'female' ? modelVoices.female : modelVoices.male;
      }
      return hit.voiceId;
    }
    // nova 是 OpenAI 女声，映射到温柔女声；其余（alloy/onyx/echo 等）用沉稳男声
    if (lower === 'nova' || lower === 'shimmer' || lower === 'fable') {
      return modelVoices.female;
    }
    return modelVoices.male;
  }

  /** Generate TTS using Alibaba Cloud Bailian CosyVoice (synchronous SpeechSynthesizer API) */
  private async generateTTSWithCosyVoice(
    apiKey: string,
    options: TTSOptions,
  ): Promise<ArrayBuffer> {
    let lastError: Error | null = null;
    const preferred = this.resolveCosyVoice(options.voice);
    const chain = preferred.model
      ? [preferred.model, ...this.cosyvoiceModels.map((m) => m.model).filter((m) => m !== preferred.model)]
      : this.cosyvoiceModels.map((m) => m.model);

    for (const modelName of chain) {
      try {
        const entry = this.cosyvoiceModels.find((m) => m.model === modelName);
        if (!entry) continue;
        const voice = modelName === preferred.model && preferred.voiceId
          ? preferred.voiceId
          : this.mapCosyVoiceVoice(options.voice, entry.voices);
        this.logger.log(`CosyVoice TTS: model=${modelName} voice=${voice} text=${(options.text || '').slice(0, 50)}...`);

        const res = await axios.post(
          'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
          {
            model: modelName,
            input: {
              text: (options.text || '').slice(0, 2000),
              voice,
              format: 'mp3',
              sample_rate: 48000,
              rate: options.speed || 1.0,
            },
          },
          {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            timeout: 120000,
          },
        );

        const audioUrl = res.data.output?.audio?.url;
        if (!audioUrl) {
          this.logger.error(`CosyVoice response: ${JSON.stringify(res.data).slice(0, 300)}`);
          throw new Error('No audio URL returned from CosyVoice');
        }

        const audioRes = await axios.get(audioUrl, {
          responseType: 'arraybuffer',
          timeout: 60000,
        });
        const buf = audioRes.data as ArrayBuffer;
        this.logger.log(`CosyVoice TTS ready (${modelName}): ${buf.byteLength} bytes`);
        return buf;
      } catch (err: any) {
        lastError = err;
        const body = err.response?.data?.error?.message || err.response?.data?.message || err.message || '';
        this.logger.warn(`CosyVoice model ${modelName} failed: [${err.response?.status}] ${body}`);
      }
    }
    throw lastError || new Error('CosyVoice TTS all models failed');
  }

  /** Generate TTS using OpenAI TTS */
  private async generateTTSWithOpenAI(
    apiKey: string,
    options: TTSOptions,
  ): Promise<ArrayBuffer> {
    try {
      const response = await axios.post(
        'https://api.openai.com/v1/audio/speech',
        {
          model: 'tts-1',
          input: options.text,
          voice: options.voice || 'alloy',
          speed: options.speed || 1.0,
        },
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          responseType: 'arraybuffer',
          timeout: 60000,
        },
      );
      return response.data;
    } catch (err: any) {
      this.logger.error(`TTS generation failed: ${err.message}`);
      throw err;
    }
  }

  /** Chat completion using configured LLM provider */
  async chatCompletion(
    messages: Array<{ role: string; content: string }>,
    options?: { temperature?: number; maxTokens?: number; model?: string; enableThinking?: boolean },
  ): Promise<string> {
    // 显式指定模型（不走降级链，调用方负责兜底）——用于批量机械任务指定快模型
    if (options?.model) {
      const key = options.model.startsWith('GLM')
        ? await this.getApiKey('zai_api_key')
        : await this.getApiKey('tongyi_api_key');
      if (key) {
        try {
          return await this.chatWithOpenAI(
            key,
            options.model.startsWith('GLM')
              ? 'https://api.z.ai/api/paas/v4/chat/completions'
              : 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
            options.model,
            messages,
            options,
          );
        } catch (err: any) {
          this.logger.warn(`chatCompletion 指定模型 ${options.model} 失败: ${err.message}`);
          throw err;
        }
      }
      throw new Error(`模型 ${options.model} 对应的 API Key 未配置`);
    }

    const provider = await this.getConfigValue('llm_provider') || 'auto';

    if (provider === 'aliyun') {
      const key = await this.getApiKey('tongyi_api_key');
      if (key) {
        // 2026-11-30：原这里单点写死 qwen3.8-flash，该模型免费额度已耗尽（实测 403
        // "Free quota exhausted"），一旦枯竭整条 forced 路径直接失效。改成小链逐个试。
        // 顺序同 auto 链：qwen3.8-max-0902 在默认 max_tokens 下实测可用，放首位。
        const forced = ['qwen3.8-max-0902', 'qwen4-max', 'qwen3.8-flash'];
        let lastErr: any;
        for (const modelId of forced) {
          try {
            this.logger.log(`Using 阿里云 ${modelId} (forced) for chat`);
            return await this.chatWithOpenAI(
              key,
              'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
              modelId,
              messages,
              options,
            );
          } catch (err: any) { lastErr = err; this.logger.warn(`阿里云 forced ${modelId} failed: ${err.message}`); }
        }
        if (lastErr) throw lastErr;
      }
    } else if (provider === 'volcengine') {
      const key = await this.getApiKey('volcengine_api_key');
      if (key) {
        this.logger.log('Using 火山引擎 Doubao (forced) for chat');
        const textModels = await this.getActiveModels('text');
        const volcModels = textModels.filter((m: any) => m.provider === 'volcengine')
          .sort((a: any, b: any) => a.priority - b.priority);
        const modelIds = volcModels.length
          ? volcModels.map((m: any) => m.model_id)
          : ['ep-20260715151139-8svqj', 'ep-20260410180453-t9zr7'];
        let lastError: any;
        for (const modelId of modelIds) {
          try {
            return await this.chatWithOpenAI(key, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', modelId, messages, options);
          } catch (err: any) {
            lastError = err;
            this.logger.warn(`Doubao ${modelId} failed: ${err.message}`);
          }
        }
        if (lastError) throw lastError;
      }
    } else if (provider === 'openai') {
      const key = await this.getApiKey('openai_api_key');
      if (key) {
        this.logger.log('Using OpenAI (forced) for chat');
        try {
          return await this.chatWithOpenAI(
            key, 'https://api.openai.com/v1/chat/completions', 'gpt-4o',
            messages, options,
          );
        } catch (err: any) { this.logger.warn(`OpenAI failed: ${err.message}`); }
      }
    } else if (provider === 'deepseek') {
      const key = await this.getApiKey('deepseek_api_key');
      if (key) {
        this.logger.log('Using DeepSeek v4 Flash (forced) for chat');
        try {
          return await this.chatWithOpenAI(
            key, 'https://api.deepseek.com/v1/chat/completions', 'deepseek-v4-flash-0731',
            messages, options,
          );
        } catch (err: any) { this.logger.warn(`DeepSeek failed: ${err.message}`); }
      }
    } else if (provider === 'zhipu') {
      const key = await this.getApiKey('zai_api_key');
      if (key) {
        this.logger.log('Using 智谱 glm-5.2 (forced) for chat');
        try {
          return await this.chatWithOpenAI(
            key, 'https://api.z.ai/api/paas/v4/chat/completions', 'glm-5.2',
            messages, options,
          );
        } catch (err: any) { this.logger.warn(`glm-5.2 failed: ${err.message}`); }
      }
    }

    // Auto mode - try each configured provider in priority order
    const aliyunKey = await this.getApiKey('tongyi_api_key');
    const zhipuKey = await this.getApiKey('zai_api_key');
    const volcKey = await this.getApiKey('volcengine_api_key');
    const openaiKey = await this.getApiKey('openai_api_key');
    const deepseekKey = await this.getApiKey('deepseek_api_key');

    if (aliyunKey) {
      // 2026-11-30 实测排序依据（真实「漫画人物解析模板」prompt，677 字符，要求 8 人 × 9 字段）：
      //   qwen3.8-max-0902：现有默认 max_tokens=2000 下即可产出合法 JSON（6 人物）→ 放首位
      //   qwen4-max：是推理模型，2000 会被 reasoning 吃掉 1908，只剩 170 字符 → 人物 0；
      //              关掉 thinking 也一样 finish=length，返回**非空的截断内容**，
      //              会绕过下面 chatWithOpenAI 的「空内容才降级」守卫，直接撞上「JSON 解析失败」。
      //              实测 cap≥8000 才稳定（6 人物），所以它只在调用方给了足够 maxTokens 时才有意义。
      //   其余 5 个 qwen3.8/3.7 当时全部 403 Free quota exhausted；智谱 glm-5.2 实测 429 余额不足。
      // DashScope 免费额度**按模型分别计**，所以别的模型 403 不代表这两个也没有。
      // 已枯竭的那些保留在链尾：你充值或额度重置后会自动重新生效，无需再改代码。
      const aliyunModels = ['qwen3.8-max-0902', 'qwen4-max', 'qwen3.8-flash', 'qwen3.7-flash', 'qwen3.8-27b', 'qwen3.8-max', 'qwen3.8-2.4t-a95b'];
      for (const modelId of aliyunModels) {
        try {
          return await this.chatWithOpenAI(aliyunKey, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', modelId, messages, options);
        } catch (err: any) {
          this.logger.warn(`阿里云 ${modelId} chat failed: ${err.message}`);
        }
      }
    }

    if (zhipuKey) {
      try {
        return await this.chatWithOpenAI(zhipuKey, 'https://api.z.ai/api/paas/v4/chat/completions', 'glm-5.2', messages, options);
      } catch (err: any) { this.logger.warn(`智谱 glm-5.2 chat failed: ${err.message}`); }
    }

    if (deepseekKey) {
      const deepseekModels = ['deepseek-v4-flash-0731', 'deepseek-v4-pro-0813'];
      for (const modelId of deepseekModels) {
        try {
          return await this.chatWithOpenAI(deepseekKey, 'https://api.deepseek.com/v1/chat/completions', modelId, messages, options);
        } catch (err: any) {
          this.logger.warn(`DeepSeek ${modelId} chat failed: ${err.message}`);
        }
      }
    }

    if (volcKey) {
      const volcTextModels = await this.getActiveModels('text');
      const volcModels = volcTextModels.filter((m: any) => m.provider === 'volcengine')
        .sort((a: any, b: any) => a.priority - b.priority);
      const volcModelIds = volcModels.length
        ? volcModels.map((m: any) => m.model_id)
        : ['ep-20260715151139-8svqj', 'ep-20260410180453-t9zr7'];
      for (const mid of volcModelIds) {
        try {
          return await this.chatWithOpenAI(volcKey, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', mid, messages, options);
        } catch (err: any) { this.logger.warn(`火山引擎 Doubao ${mid} chat failed: ${err.message}`); }
      }
    }

    if (openaiKey) {
      try {
        return await this.chatWithOpenAI(openaiKey, 'https://api.openai.com/v1/chat/completions', 'gpt-4o', messages, options);
      } catch (err: any) { this.logger.warn(`OpenAI chat failed: ${err.message}`); }
    }

    this.logger.warn('No LLM API key configured or all providers failed');
    // 这是整条 LLM 链路的终点：走到这里说明所有 provider 都试过了。
    // 返回 '' 会让上层报成「模型未返回有效 JSON」这种误导性文案（本项目踩过），
    // 所以真正的根因只能靠这里告警来暴露。
    void this.notify.alert(
      'llm-all-providers-failed',
      'LLM 全部 provider 失败或未配置密钥',
      'chatCompletion() 走完所有兜底仍返回空串。上层会把它显示成「模型未返回有效 JSON」，' +
      '真实原因需要看同时段的 warn（Key 未配置 / 额度耗尽 / 401 / 429 / 网络）。',
    );
    return '';
  }

  private async chatWithOpenAI(
    apiKey: string,
    url: string,
    model: string,
    messages: Array<{ role: string; content: string }>,
    options?: { temperature?: number; maxTokens?: number; enableThinking?: boolean },
  ): Promise<string> {
    try {
      const payload: Record<string, unknown> = {
        model,
        messages,
        temperature: options?.temperature ?? 0.7,
        max_tokens: options?.maxTokens ?? 2000,
      };
      // 2026-11-30：现在还有免费额度的两个 qwen 都是**推理模型**，thinking 会把一次
      // 结构化抽取拖到 ~100s（实测 qwen3.8-max-0902 开思考 100s / 关思考 26.8s，
      // 两者都能产出合法的 6 人物 JSON）。关掉快 4 倍。
      // ⚠️ 只在 DashScope 兼容模式上发这个参数：z.ai / deepseek / volc / openai 的
      //    chat/completions 不认 enable_thinking，多传字段有被 400 拒掉的风险。
      if (typeof options?.enableThinking === 'boolean' && url.includes('dashscope.aliyuncs.com')) {
        payload.enable_thinking = options.enableThinking;
      }
      const response = await axios.post(
        url,
        payload,
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 300000,
        },
      );
      const content = response.data.choices?.[0]?.message?.content;
      // 空内容视为失败：触发上层降级链（实测 GLM-4.5-Air 并发限流时返回 200+空 content，不抛错则不会降级）
      if (!content || !content.trim()) {
        throw new Error(`模型 ${model} 返回空内容（finish=${response.data.choices?.[0]?.finish_reason || 'unknown'}），可能被限流`);
      }
      return content;
    } catch (err: any) {
      this.logger.error(`LLM call failed: ${err.message}`);
      throw err;
    }
  }

  /**
   * 参考图反推提示词。
   * mode='video'（默认）：视频/分镜描述，供图生视频、viral、smartPlan 使用，行为保持不变。
   * mode='i2i'：图生图专用 —— 三图职责分离、逐件服装、单张画面，严禁镜头/分镜/多格语言。
   *   原因：视频分镜式反推会把「三张参考图」翻译成「三个镜头」，导致模型输出三格拼图。
   */
  async generateSmartDescription(
    imageUrls: string[],
    mode: 'video' | 'i2i' = 'video',
    roleHints?: string[],
    structuredHints?: string[],
  ): Promise<string> {
    if (!imageUrls || imageUrls.length === 0) {
      throw new Error('请提供至少一张图片');
    }

    const provider = await this.getConfigValue('llm_provider') || 'auto';
    const isI2i = mode === 'i2i';
    // 参考图一致性模式会传每张图的用途（face/outfit/pose/scene/style/none）。
    // 未传时保持原行为，避免影响普通图生图与图生视频反推。
    const roleLabels: Record<string, string> = {
      face: '五官 / 身份（只取脸型、五官、发型、肤色；绝不复制该图背景、服装、姿势与画风）',
      outfit: '服装 / 配饰（只取上衣、下装、外套、鞋履、配饰的款式与配色；绝不复制该图人物身份、姿势、背景与画风）',
      pose: '姿势 / 动作（只取体态、手势、站姿、朝向与重心；绝不复制该图人物长相、发型、服装、道具、背景与画风）',
      scene: '场景 / 背景（只取环境或图案；若图中有人物必须完全忽略人物，只保留其背后的场景/图形/文字/配色）',
      style: '风格 / 画风（只取渲染风格、材质质感；绝不复制该图主体、服装、姿势、背景）',
      none: '自由参考（仅作为氛围点缀，不得整图搬运）',
    };
    const roleLines = isI2i && roleHints?.length
      ? roleHints.map((r, i) => `图${i + 1}：${roleLabels[r] || roleLabels.none}`).join('\n')
      : '';
    // 背景排他：多图里最容易出错的是背景——模型会嫌海报"不够真实"而退用别的图的真实场景。
    // 必须点名"只从指定为背景的那张图取背景，忽略其它图背景，不要替换为更真实的场景"。
    const sceneExclusiveRule = roleHints?.includes('scene')
      ? '\n背景排他铁律：先用 5–10 个具体词概括被指定为「场景/背景」那张图自身可见的环境、色彩、结构与布局，不要套用任何示例图案名，最终只使用这个概括出的背景；其它图只提供身份/服装/姿势/风格，绝不使用它们的背景，即使更醒目、更像海报或图案丰富也不要用。若背景图本身含有人物，必须完全忽略该人物，只取其后方的环境或平面图案；按新人物重新布光并补接地阴影。禁止改用其它图里更真实的场景来替代。'
      : '';
    const roleInstruction = roleLines
      ? `\n\n【用户已为每张参考图指定用途，必须严格遵守】\n${roleLines}\n禁止套用默认的「第1张身份、第2张服装、第3张姿势」顺序；每张图只提取其指定用途范围内的特征，禁止把整张参考图的人物像素、背景或画风搬进结果。最终画面只生成一个人物，必须重新渲染，统一光照方向、透视与接地阴影，不得拼贴或抠图。${sceneExclusiveRule}`
      : '';
    // 用户在结构化构造器里选的维度 = 明确生成目标，必须原样写进反推结果，
    // 否则反推只会描述「图里有什么」，无法体现「我要生成什么」。
    const structuredLines = isI2i && structuredHints?.length
      ? structuredHints.map((s) => `- ${s}`).join('\n')
      : '';
    const structuredInstruction = structuredLines
      ? `\n\n【用户已在提示词构造器选定以下生成目标，必须完整纳入输出，不要改写其含义】\n${structuredLines}\n参考图只提供身份/服装等素材，用户选定目标是最终画面要求；两者冲突时以用户目标为准，不要为了贴合参考图而丢失用户目标。`
      : '';
    const i2iRoleRule = roleLines
      ? '严格按用户指定的每张图用途写明职责分工，并逐条注明该图不得复制什么；'
      : '写明每张参考图的职责分工（如第1张人物身份、第2张服饰、第3张姿势，按实际张数调整）；';
    // 构造器选了场景/背景类目标时，也不该再强制纯色背景
    const wantsScene = !!roleHints?.includes('scene') || !!structuredHints?.some((s) => /背景|场景/.test(s));
    const backgroundRule = wantsScene
      ? '明确要求生成「单张完整画面、一个人物」：先用 5–10 个具体词概括被指定为场景/背景那张图自身可见的环境、色彩、结构与布局，不要套用任何示例图案名，最终只使用这个概括出的背景；若图中有人物则完全忽略人物，只取环境或图案；绝不使用其它参考图的背景，即使更醒目、更像海报或图案丰富也不要用，也不要替换为更真实的场景；按新人物重新布光、补接地阴影；不得纯色背景；'
      : '明确要求生成「单张完整人像照片、一个人物、纯色简洁背景」；';
    const lengthRule = structuredLines ? '250 字以内' : '150 字以内';
    const systemPrompt = isI2i
      ? `你是「图生图 / 多图融合」提示词专家。仔细观察参考图，输出一段用于 AI 图像生成的中文提示词。必须：1) ${i2iRoleRule}2) 逐件写清服装的版型、颜色、材质与配件 3) 用可观察的几何关系描述目标姿势 4) ${backgroundRule}严禁出现：镜头、分镜、转场、多场景拼贴、拼图、三格、多格、「先…再…最后…」的镜头顺序、情绪氛围叙事。只输出一段 ${lengthRule}的提示词，不要解释、标题或编号。${roleInstruction}${structuredInstruction}`
      : '你是一个专业的视频创作助手。请仔细观察提供的图片，生成一个详细的中文描述，适合用于AI视频生成。描述应包含：1. 画面中的主要角色/物体 2. 场景环境 3. 人物动作或姿态 4. 情绪氛围 5. 镜头运动建议。描述要生动具体，200字以内。';

    const userPrompt = isI2i
      ? `请根据提供的 ${imageUrls.length} 张参考图，生成一段用于图生图的中文提示词（单张画面、职责分离、逐件服装）。${roleLines ? '请严格按【用户已指定】的用途分工描述。' : ''}${structuredLines ? '请务必把【用户已选定的生成目标】完整写进结果。' : ''}`
      : `请根据提供的${imageUrls.length}张图片，生成一段用于AI视频生成的中文描述。`;

    if (provider === 'aliyun' || provider === 'auto') {
      this.logger.warn('阿里云全模态模型已全部失效，跳过视觉链');
    }

    if (provider === 'volcengine' || provider === 'auto') {
      const key = await this.getApiKey('volcengine_api_key');
      if (key) {
        try {
          this.logger.log('Using 火山引擎 Doubao-VL for image description');
          const textModels = await this.getActiveModels('text');
          const volcModels = textModels.filter((m: any) => m.provider === 'volcengine' && (m.sub_capability === 'vision' || m.model_id.includes('vision')))
            .sort((a: any, b: any) => a.priority - b.priority);
          const modelId = volcModels.length
            ? volcModels[0].model_id
            : 'doubao-vision-pro-32k-250115';
          const result = await this.chatWithVision(key, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', modelId, systemPrompt, userPrompt, imageUrls);
          if (result) return result;
        } catch (err: any) {
          this.logger.warn(`Doubao-VL failed: ${err.message}`);
        }
      }
    }

    if (provider === 'zhipu' || provider === 'auto') {
      const key = await this.getApiKey('zai_api_key');
      if (key) {
        const zhipuVisionModels = ['GLM-4.6V-Flash', 'GLM-4.1V-Thinking-Flash'];
        for (const model of zhipuVisionModels) {
          try {
            this.logger.log(`Using 智谱 ${model} for image description`);
            const result = await this.chatWithVision(key, 'https://api.z.ai/api/paas/v4/chat/completions', model, systemPrompt, userPrompt, imageUrls);
            if (result) return result;
          } catch (err: any) {
            this.logger.warn(`${model} failed: ${err.message}`);
          }
        }
      }
    }

    if (provider === 'openai' || provider === 'auto') {
      const key = await this.getApiKey('openai_api_key');
      if (key) {
        try {
          this.logger.log('Using GPT-4o Vision for image description');
          const result = await this.chatWithVision(key, 'https://api.openai.com/v1/chat/completions', 'gpt-4o', systemPrompt, userPrompt, imageUrls);
          if (result) return result;
        } catch (err: any) {
          this.logger.warn(`GPT-4o failed: ${err.message}`);
        }
      }
    }

    // 降级：如果所有多模态模型都失败，使用纯文本模型生成通用描述
    this.logger.warn('所有多模态模型不可用，降级为纯文本生成通用描述');
    const textFallback = await this.generateDescriptionFromText(imageUrls, mode, roleHints, structuredHints);
    if (textFallback) return textFallback;

    throw new Error('所有模型均不可用，请检查API密钥配置或手动输入描述');
  }

  /**
   * 通用多模态分析：发送自定义提示词 + 图片帧到视觉模型
   */
  async analyzeFrames(systemPrompt: string, userPrompt: string, imageUrls: string[]): Promise<string> {
    if (!imageUrls || imageUrls.length === 0) throw new Error('请提供至少一张图片');

    const provider = await this.getConfigValue('llm_provider') || 'auto';

    // Aliyun vision models
    if (provider === 'aliyun' || provider === 'auto') {
      this.logger.warn('阿里云全模态模型已全部失效，跳过视觉链');
    }

    // Volcengine vision
    if (provider === 'volcengine' || provider === 'auto') {
      const key = await this.getApiKey('volcengine_api_key');
      if (key) {
        try {
          const textModels = await this.getActiveModels('text');
          const volcModels = textModels.filter((m: any) => m.provider === 'volcengine' && (m.sub_capability === 'vision' || m.model_id.includes('vision')))
            .sort((a: any, b: any) => a.priority - b.priority);
          const modelId = volcModels.length ? volcModels[0].model_id : 'doubao-vision-pro-32k-250115';
          const result = await this.chatWithVision(key, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', modelId, systemPrompt, userPrompt, imageUrls);
          if (result) return result;
        } catch (err: any) {
          this.logger.warn(`Doubao-VL failed: ${err.message}`);
        }
      }
    }

    // Zhipu vision
    if (provider === 'zhipu' || provider === 'auto') {
      const key = await this.getApiKey('zai_api_key');
      if (key) {
        const zhipuVisionModels = ['GLM-4.6V-Flash', 'GLM-4.1V-Thinking-Flash'];
        for (const model of zhipuVisionModels) {
          try {
            const result = await this.chatWithVision(key, 'https://api.z.ai/api/paas/v4/chat/completions', model, systemPrompt, userPrompt, imageUrls);
            if (result) return result;
          } catch (err: any) {
            this.logger.warn(`${model} failed: ${err.message}`);
          }
        }
      }
    }

    // OpenAI vision
    if (provider === 'openai' || provider === 'auto') {
      const key = await this.getApiKey('openai_api_key');
      if (key) {
        try {
          const result = await this.chatWithVision(key, 'https://api.openai.com/v1/chat/completions', 'gpt-4o', systemPrompt, userPrompt, imageUrls);
          if (result) return result;
        } catch (err: any) {
          this.logger.warn(`GPT-4o failed: ${err.message}`);
        }
      }
    }

    throw new Error('所有多模态模型均不可用');
  }

  /**
   * 视觉质检：检查生成视频的画面质量（手部变形/糊脸/闪帧等）与角色一致性。
   * 复用 analyzeFrames 多模态链路（qwen3-vl-flash 优先）。
   * @param frames 抽帧图片（本地 output 路径或公网 URL）
   * @param options.referenceImage 角色参考图（可选，做一致性比对）
   * @returns pass: 'pass' | 'flag' | 'unknown'（unknown=质检模型不可用，不阻断生成）
   */
  async visualCheck(
    frames: string[],
    options?: {
      referenceImage?: string;
      strictness?: 'strict' | 'normal' | 'loose';
      subjectName?: string;
    },
  ): Promise<{ pass: 'pass' | 'flag' | 'unknown'; issues: string[]; consistency?: string; raw: string }> {
    const unknown = { pass: 'unknown' as const, issues: [], raw: '' };
    if (!frames || frames.length === 0) return unknown;

    const strictness = options?.strictness || 'normal';
    const strictRules: Record<string, string> = {
      strict: '凡是存在任何肢体/面部/几何变形、任何画面瑕疵、任何与参考图不一致，一律判定 flag',
      normal: '轻微的构图/光线瑕疵不算问题；明显的肢体变形、面部崩坏、手指异常、文字错乱必须 flag',
      loose: '只对严重崩坏（人脸无法辨认、肢体严重扭曲、画面花屏）判定 flag，轻微瑕疵放行',
    };

    const systemPrompt = `你是一名专业的视频质量检测员。你的任务是对 AI 生成的视频抽帧画面做质检，判断画面是否存在明显缺陷。
缺陷类型包括：手部或肢体变形（多指/断指/关节扭曲）、面部崩坏（五官错位/糊脸/表情怪异）、几何变形（铠甲/建筑/道具花纹扭曲）、画面异常（花屏/黑屏/闪帧/重影）、文字错乱（字幕乱码/贴图破损）。
${options?.referenceImage ? `另外需要将画面主体与参考图进行一致性比对：主体是否为同一角色/同一款装甲/同一个人物设定。` : ''}
${strictRules[strictness]}
请严格只输出如下 JSON（不要输出任何其他内容）：
{
  "pass": "pass" 或 "flag",
  "issues": ["缺陷描述1", "缺陷描述2"],
  ${options?.referenceImage ? `"consistency": "一致" 或 "不一致（原因简述）"` : '"consistency": ""'}
}`;

    const userPrompt = `请对以下 ${frames.length} 张视频抽帧画面进行质检。${
      options?.referenceImage ? `第 ${frames.length + 1} 张是角色参考图（用于一致性比对）。` : ''
    }`;

    const imageUrls = [...frames];
    if (options?.referenceImage) imageUrls.push(options.referenceImage);

    try {
      const raw = await this.analyzeFrames(systemPrompt, userPrompt, imageUrls);
      const cleaned = (raw || '').replace(/```(?:json)?\s*/gi, '').trim();
      const parsed = JSON.parse(cleaned);
      const pass = parsed.pass === 'flag' ? 'flag' : parsed.pass === 'pass' ? 'pass' : 'unknown';
      const issues: string[] = Array.isArray(parsed.issues) ? parsed.issues.map(String).slice(0, 5) : [];
      this.logger.log(`[质检] 结果 pass=${pass} issues=${JSON.stringify(issues)} consistency=${parsed.consistency || ''}`);
      return { pass, issues, consistency: parsed.consistency || undefined, raw };
    } catch (err: any) {
      this.logger.warn(`[质检] 视觉模型调用失败（视为 unknown，不阻断生成）: ${err.message}`);
      return unknown;
    }
  }

  private async generateDescriptionFromText(
    imageUrls: string[],
    mode: 'video' | 'i2i' = 'video',
    roleHints?: string[],
    structuredHints?: string[],
  ): Promise<string> {
    try {
      const provider = await this.getConfigValue('llm_provider') || 'auto';
      const roleLabelMap: Record<string, string> = {
        face: '五官 / 身份（只取面部，不复制背景服装姿势画风）',
        outfit: '服装 / 配饰（只取服装配色，不复制身份姿势背景画风）',
        pose: '姿势 / 动作（只取身体几何，不复制长相服装道具背景画风）',
        scene: '场景 / 背景（只取环境图案，含人物则忽略人物）',
        style: '风格 / 画风（只取质感画风，不复制主体背景）',
        none: '自由参考（不得整图搬运）',
      };
      const roleLines = mode === 'i2i' && roleHints?.length
        ? roleHints.map((r, i) => `图${i + 1}：${roleLabelMap[r] || roleLabelMap.none}`).join('\n')
        : '';
      const wantsSceneFallback = !!roleHints?.includes('scene') || !!structuredHints?.some((s) => /背景|场景/.test(s));
      const sceneBackgroundRule = wantsSceneFallback
        ? '先用 5–10 个具体词概括被指定为场景/背景那张图自身可见的环境、色彩、结构与布局，不要套用任何示例图案名，最终只使用这个概括出的背景，若图中有人物则完全忽略人物，忽略其它图的背景，即使更醒目、更像海报或图案丰富也不要用，按新人物重新布光并补接地阴影，不要纯色背景'
        : '并明确「生成单张完整人像照片、一个人物、纯色简洁背景」';
      const structuredFallback = structuredHints?.length
        ? `\n用户选定的生成目标（必须完整纳入输出）：\n${structuredHints.join('\n')}`
        : '';
      const systemPrompt = mode === 'i2i'
        ? `你是图生图提示词专家。输出一段用于 AI 图像生成的中文提示词：${roleLines ? '严格按用户为每张图指定的用途写明分工；' : '写明每张参考图的分工；'}逐件服装、目标姿势，${sceneBackgroundRule}。严禁镜头、分镜、多场景拼贴、拼图、三格、镜头顺序。${structuredFallback ? '250' : '150'}字以内，只输出提示词。${roleLines ? `\n用户指定用途：\n${roleLines}` : ''}${structuredFallback}`
        : `你是一个专业的视频创作助手。请根据用户提供的图片信息，生成一个详细的中文描述，适合用于AI视频生成。描述应生动具体，200字以内。`;
      const imageInfo = imageUrls.map((url, i) =>
        `图片${i + 1}: ${url.split('/').pop() || url}${roleLines ? `（用途：${roleLabelMap[roleHints?.[i] || 'none'] || roleLabelMap.none}）` : ''}`
      ).join('\n');
      const userPrompt = mode === 'i2i'
        ? `以下是用户上传的参考图列表，请生成一段图生图提示词（单张画面、职责分离、逐件服装）：\n${imageInfo}`
        : `以下是用户上传的图片列表，请为这些图片生成一个视频描述：\n${imageInfo}\n\n请生成一个适合AI视频生成的中文描述，包含：主要角色/物体、场景环境、动作姿态、情绪氛围等。`;

      if (provider === 'aliyun' || provider === 'auto') {
        const key = await this.getApiKey('tongyi_api_key');
        if (key) {
          const result = await this.chatCompletion([
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ], { temperature: 0.7, maxTokens: 2000 });
          if (result) return result;
        }
      }

      if (provider === 'zhipu' || provider === 'auto') {
        const key = await this.getApiKey('zai_api_key');
        if (key) {
          const result = await this.chatCompletion([
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ], { temperature: 0.7, maxTokens: 2000 });
          if (result) return result;
        }
      }

      return `根据上传的${imageUrls.length}张图片生成的视频描述。请在图片生视频页面补充具体的场景、人物和动作描述。`;
    } catch (err) {
      this.logger.warn(`文本降级也失败了: ${err.message}`);
      return `根据上传的${imageUrls.length}张图片生成的视频描述。请补充具体描述。`;
    }
  }

  private async chatWithVision(
    apiKey: string,
    url: string,
    model: string,
    systemPrompt: string,
    userPrompt: string,
    imageUrls: string[],
  ): Promise<string> {
    try {
      const content: any[] = [{ type: 'text', text: userPrompt }];
      let successCount = 0;
      let failCount = 0;

      for (const imgUrl of imageUrls) {
        let imageContent: any;
        try {
          // 尝试下载图片并转换为 base64，确保多模态模型可以访问
          const base64Image = await this.imageToBase64(imgUrl);
          let mimeType = 'image/jpeg';
          
          // 从 URL 推断 MIME 类型
          if (imgUrl.includes('.')) {
            const ext = imgUrl.split('?')[0].split('.').pop()?.toLowerCase();
            const mimeMap: Record<string, string> = {
              'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 
              'png': 'image/png', 'gif': 'image/gif', 
              'webp': 'image/webp', 'bmp': 'image/bmp'
            };
            mimeType = mimeMap[ext || ''] || 'image/jpeg';
          }
          
          // 检查 base64 长度，太小可能是无效图片
          if (base64Image.length < 100) {
            this.logger.warn(`图片 ${imgUrl.substring(0, 50)}... base64 太小 (${base64Image.length} chars)，可能无效`);
            failCount++;
            continue;
          }
          
          imageContent = { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64Image}` } };
          this.logger.log(`成功转换图片 ${imgUrl.substring(0, 50)}... 为 base64 (${base64Image.length} chars)`);
          successCount++;
        } catch (imgErr) {
          this.logger.error(`图片下载失败: ${imgUrl.substring(0, 50)}... - ${imgErr.message}`);
          // 不再降级使用原始 URL，因为阿里云无法访问 localhost 或内网 URL
          failCount++;
          continue;
        }
        content.push(imageContent);
      }

      // 如果没有成功下载任何图片，抛出错误
      if (successCount === 0) {
        throw new Error(`所有图片下载失败 (${imageUrls.length}/${imageUrls.length})，无法调用多模态模型。请检查图片 URL 是否为公网可访问地址。`);
      }

      this.logger.log(`图片处理完成: 成功 ${successCount}, 失败 ${failCount}`);

      const requestBody = {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content },
        ],
        temperature: 0.7,
        max_tokens: 2000,
      };

      this.logger.log(`调用多模态 API: model=${model}, images=${successCount}, url=${url}`);
      this.logger.debug(`请求体预览: ${JSON.stringify(requestBody).substring(0, 500)}`);

      const response = await axios.post(
        url,
        requestBody,
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 60000,
        },
      );
      this.logger.log(`多模态 API 响应成功`);
      return response.data.choices?.[0]?.message?.content || '';
    } catch (err: any) {
      this.logger.error(`Vision LLM call failed: ${err.message}`);
      if (err.response) {
        this.logger.error(`响应状态码: ${err.response.status}`);
        this.logger.error(`响应详情: ${JSON.stringify(err.response.data).substring(0, 500)}`);
      }
      throw err;
    }
  }

  private async imageToBase64(imagePath: string): Promise<string> {
    try {
      // 处理 data: URI（前端上传的 base64 图片）
      if (imagePath.startsWith('data:')) {
        const match = imagePath.match(/^data:image\/\w+;base64,(.+)$/);
        if (match) {
          this.logger.log(`从 data URI 提取 base64 (${match[1].length} chars)`);
          return match[1];
        }
        throw new Error(`无效的 data URI 格式`);
      }

      // 处理本地文件路径（仅允许 output 目录内：/static/xxx、纯文件名、output 内绝对路径）
      if (!imagePath.startsWith('http')) {
        const safePath = resolveSafeStaticPath(imagePath);
        if (!safePath || !fs.existsSync(safePath)) {
          throw new Error(`本地文件不存在或路径不安全: ${imagePath}`);
        }
        const filePath = safePath;

        const data = fs.readFileSync(filePath);
        if (data.length < 100) {
          throw new Error(`文件太小 (${data.length} bytes)，可能无效: ${filePath}`);
        }
        
        this.logger.log(`读取本地文件: ${filePath} (${data.length} bytes)`);
        return data.toString('base64');
      }
      
      // 处理远程 URL（SSRF 防护：拒绝非 http/https 与内网地址）
      // M4：禁用自动重定向，手动逐跳跟随（每跳重新过 SSRF 检查），防 302 跳内网绕过
      let currentUrl = imagePath;
      let response: any = null;
      for (let hop = 0; hop <= 5; hop++) {
        await assertSafeRemoteUrl(currentUrl);
        response = await axios.get(currentUrl, {
          responseType: 'arraybuffer',
          timeout: 15000,
          maxRedirects: 0,
          validateStatus: (s) => s >= 200 && s < 400,
        });
        if (response.status >= 300 && response.status < 400) {
          const loc = response.headers?.location;
          if (!loc) throw new Error('重定向缺少 Location 头');
          if (hop === 5) throw new Error('重定向次数超过上限');
          currentUrl = new URL(loc, currentUrl).toString();
          continue;
        }
        break;
      }
      if (!response || response.status >= 300) throw new Error('下载失败');
      
      if (response.data.length < 100) {
        throw new Error(`下载文件太小 (${response.data.length} bytes)，可能无效`);
      }
      
      this.logger.log(`下载远程文件: ${imagePath.substring(0, 50)}... (${response.data.length} bytes)`);
      return Buffer.from(response.data).toString('base64');
    } catch (err) {
      this.logger.error(`Failed to convert image to base64: ${err.message}`);
      throw err;
    }
  }

  private getMimeType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.bmp': 'image/bmp',
    };
    return mimeMap[ext] || 'image/jpeg';
  }

  private getPlaceholderImage(options: ImageGenerationOptions): string {
    const outputDir = path.resolve(process.cwd(), 'output');
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

    const width = options.width || 1080;
    const height = options.height || 1920;
    const outputPath = path.join(outputDir, `placeholder_${Date.now()}.png`);

    try {
      // Generate a single-frame PNG image with a gradient-like colored background
      execSync(
        `ffmpeg -y -f lavfi -i "color=c=0x7C3AED:s=${width}x${height}:d=0.1" -frames:v 1 "${outputPath}"`,
        { timeout: 10000 },
      );
      this.logger.log(`Placeholder image created: ${outputPath}`);
      return outputPath;
    } catch {
      // Ultra-fallback: tiny colored square
      const fallbackPath = path.join(outputDir, `placeholder_fallback_${Date.now()}.png`);
      try {
        execSync(
          `ffmpeg -y -f lavfi -i "color=c=0x7c3aed:s=${width}x${height}:d=0.1" -frames:v 1 "${fallbackPath}"`,
          { timeout: 10000 },
        );
        return fallbackPath;
      } catch {
        this.logger.error(`Cannot generate placeholder image — ffmpeg may be broken`);
        // Return a path anyway; caller will check fs.existsSync
        return fallbackPath;
      }
    }
  }

  /** Convert resolution label + ratio to pixel dimensions */
  resolveVideoDimensions(resolution: string, ratio: string): [number, number] {
    const [rw, rh] = ratio.split(':').map(Number);
    const base = parseInt(resolution);
    if (rw <= rh) {
      return [base, Math.round(base * rh / rw)];
    }
    return [Math.round(base * rw / rh), base];
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Return display-friendly info about the models currently in use */
  async getModelDisplayInfo() {
    try {
      const imageModels = await this.getActiveModels('image');
      const videoModels = await this.getActiveModels('video');
      this.logger.log(`imageModels count: ${imageModels?.length ?? 0}, videoModels count: ${videoModels?.length ?? 0}`);
  
      const image = imageModels?.[0] || null;
  
      const r2v = videoModels?.find((m: any) => m.model_id?.toLowerCase().includes('r2v')) || null;
      const i2v = videoModels?.find((m: any) => m.model_id?.toLowerCase().includes('i2v')) || null;
  
      const llmProvider = (await this.getConfigValue('llm_provider')) || 'auto';
      const hasAliKey = await this.getApiKey('tongyi_api_key');
      const hasZhipuKey = await this.getApiKey('zai_api_key');
      const hasVolcKey = await this.getApiKey('volcengine_api_key');
      const hasOpenaiKey = await this.getApiKey('openai_api_key');
      const hasDeepseekKey = await this.getApiKey('deepseek_api_key');
      const useAli = llmProvider === 'aliyun' || (llmProvider === 'auto' && hasAliKey);
      const useZhipu = !useAli && (llmProvider === 'zhipu' || (llmProvider === 'auto' && hasZhipuKey));
      const useVolc = !useAli && !useZhipu && (llmProvider === 'volcengine' || (llmProvider === 'auto' && hasVolcKey));
      const useOpenai = !useAli && !useZhipu && !useVolc && (llmProvider === 'openai' || (llmProvider === 'auto' && hasOpenaiKey));
      const useDeepseek = !useAli && !useZhipu && !useVolc && !useOpenai && (llmProvider === 'deepseek' || (llmProvider === 'auto' && hasDeepseekKey));
  
      let llmName = '未配置';
      if (useAli) llmName = '通义千问 3.8 Flash (阿里云)';
      else if (useZhipu) llmName = '智谱 GLM 5.2';
      else if (useVolc) llmName = '豆包 Doubao (火山引擎)';
      else if (useOpenai) llmName = 'GPT-4o (OpenAI)';
      else if (useDeepseek) llmName = 'DeepSeek V4 Flash';
  
      if (llmName === '未配置') {
        const textModels = await this.getActiveModels('text');
        if (textModels?.[0]) {
          llmName = `${textModels[0].model_name} (${textModels[0].provider})`;
        }
      }
  
      return {
        llm: llmName,
        image: image ? `${image.model_name}` : '未配置',
        videoR2V: r2v ? `${r2v.model_name}` : '未配置',
        videoI2V: i2v ? `${i2v.model_name}` : '未配置',
      };
    } catch (err: any) {
      this.logger.error(`getModelDisplayInfo failed: ${err.message}`, err.stack);
      throw err;
    }
  }
}
