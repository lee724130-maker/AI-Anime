import { Controller, Get, Post, Delete, Body, Param, ParseIntPipe, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { GenerateService } from './generate.service';
import { AIServiceUtil } from '../../utils/ai-service.util';

@Controller('api/generate')
@UseGuards(JwtAuthGuard)
export class GenerateController {
  constructor(
    private readonly generateService: GenerateService,
    private readonly aiService: AIServiceUtil,
  ) {}

  /** 阶段3 3.2：队列状态（排队位次/预计时长），前端据此显示真实进度而非静态文案 */
  @Get('queue-status')
  queueStatus(@Query('taskId') taskId?: string) {
    const status = this.generateService.getQueueStatus();
    const id = taskId ? Number(taskId) : NaN;
    return {
      ...status,
      myPosition: Number.isFinite(id) ? this.generateService.getTaskQueuePosition(id) : 0,
      isRunning: Number.isFinite(id) ? this.generateService.isTaskRunning(id) : false,
    };
  }

  @Post('text-to-image')
  textToImage(@Req() req, @Body() body: {
    prompt: string;
    style?: string;
    num_images?: number;
    model?: string;
    width?: number;
    height?: number;
    image_size?: string;
  }) {
    return this.generateService.textToImage(req.user.id, body);
  }

  @Post('text-to-video')
  textToVideo(@Req() req, @Body() body: {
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
    return this.generateService.textToVideo(req.user.id, body);
  }

  @Post('image-to-video')
  imageToVideo(@Req() req, @Body() body: {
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
    return this.generateService.imageToVideo(req.user.id, body);
  }

  @Post('image-to-image')
  imageToImage(@Req() req, @Body() body: {
    images: string[];
    prompt: string;
    model?: string;
    image_size?: string;
    ratio?: string;
  }) {
    return this.generateService.imageToImage(req.user.id, body);
  }

  @Post('smart-describe')
  smartDescribe(@Req() req, @Body() body: { images: string[]; mode?: 'video' | 'i2i'; roles?: string[]; structured?: string[] }) {
    return this.generateService.smartDescribe(req.user.id, body);
  }

  @Post('smart-plan')
  smartPlan(@Req() req, @Body() body: { prompt: string; images?: string[]; mode?: string; style?: string; duration?: number; voiceoverType?: string }) {
    return this.generateService.smartPlan(req.user.id, body);
  }

  @Get('tts-voices')
  ttsVoices() {
    return this.generateService.getTTSVoices();
  }

  @Get('tasks')
  listTasks(@Req() req, @Query('page') page: number, @Query('limit') limit: number, @Query('type') type: string, @Query('status') status: string) {
    return this.generateService.listTasks(req.user.id, page || 1, limit || 20, type || '', status || '');
  }

  /** Studio 画布节点生成后轮询用；放在 tasks/:id/retry 之前不影响 POST 路由 */
  @Get('tasks/:id')
  getTask(@Req() req, @Param('id', ParseIntPipe) id: number) {
    return this.generateService.getTask(req.user.id, id);
  }

  @Get('credit-rules')
  creditRules() {
    return this.generateService.getCreditRules();
  }

  @Post('tasks/:id/retry')
  retryTask(@Req() req, @Param('id', ParseIntPipe) id: number) {
    return this.generateService.retryTask(req.user.id, id);
  }

  /** 一键清理当前用户全部失败任务（单次最多 500 条，超出再点一次） */
  @Post('tasks/delete-failed')
  deleteFailedTasks(@Req() req) {
    return this.generateService.deleteFailedTasks(req.user.id);
  }

  @Delete('tasks/:id')
  deleteTask(@Req() req, @Param('id', ParseIntPipe) id: number) {
    return this.generateService.deleteTask(req.user.id, id);
  }

  @Get('quota')
  async getQuota() {
    return this.aiService.getQuotaStatus();
  }
}
