import { Module } from '@nestjs/common';
import { AIServiceUtil } from './ai-service.util';
import { FFmpegUtil } from './ffmpeg.util';
import { AdminModule } from '../modules/admin/admin.module';
import { NotifyModule } from '../modules/notify/notify.module';

@Module({
  imports: [AdminModule, NotifyModule],
  providers: [AIServiceUtil, FFmpegUtil],
  exports: [AIServiceUtil, FFmpegUtil],
})
export class UtilsModule {}
