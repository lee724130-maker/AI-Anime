import { Controller, Get, Post, Body, Req, Param } from '@nestjs/common';
import { DemoService } from './demo.service';

/**
 * 免登录体验接口（2026-12-14）
 * 不加 @UseGuards(JwtAuthGuard) —— 天然匿名可访问；全局只有 ThrottlerGuard。
 * 限流在 DemoService 内按 IP 每日次数实现。
 */
@Controller('api/demo')
export class DemoController {
  constructor(private readonly demoService: DemoService) {}

  /** 剩余免费次数 */
  @Get('quota')
  quota(@Req() req) {
    return this.demoService.quota(this.clientIp(req));
  }

  /** 提交体验生成（参考图一致性，最多 3 张） */
  @Post('generate')
  submit(@Req() req, @Body() body: { images: string[]; prompt: string; model?: string }) {
    return this.demoService.submit(this.clientIp(req), body);
  }

  /** 轮询任务状态 */
  @Get('job/:id')
  getJob(@Param('id') id: string) {
    const job = this.demoService.getJob(id);
    if (!job) return null;
    // 只回前端需要的字段，不暴露内部数据
    return {
      status: job.status,
      progress: job.progress,
      ...(job.status === 'completed' ? { resultUrl: job.resultUrl, thumbUrl: job.thumbUrl } : {}),
      ...(job.status === 'failed' ? { error: job.error } : {}),
    };
  }

  /** 取真实 IP（信任 X-Forwarded-For 首段，nginx 反代场景） */
  private clientIp(req): string {
    const xff = req.headers?.['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
    return req.ip || req.socket?.remoteAddress || 'unknown';
  }
}
