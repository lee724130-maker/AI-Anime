import { Module } from '@nestjs/common';
import { DemoController } from './demo.controller';
import { DemoService } from './demo.service';
import { UtilsModule } from '../../utils/utils.module';
import { FileSecurityModule } from '../../common/security/file-security.module';

/**
 * 免登录体验模块（2026-12-14）
 * 独立模块，不依赖 GenerateModule/CreditsModule —— 完全独立于付费链路。
 */
@Module({
  imports: [UtilsModule, FileSecurityModule],
  controllers: [DemoController],
  providers: [DemoService],
})
export class DemoModule {}
