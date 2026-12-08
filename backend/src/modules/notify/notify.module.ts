import { Module } from '@nestjs/common';
import { NotifyService } from './notify.service';
import { NotifyController } from './notify.controller';

/**
 * 站内告警模块。
 *
 * 不声明 imports：DistributedLockService 由 CommonModule（@Global）提供，
 * DataSource 由 TypeOrmModule.forRoot 全局注入 —— 与 CleanupModule 同构。
 */
@Module({
  controllers: [NotifyController],
  providers: [NotifyService],
  exports: [NotifyService],
})
export class NotifyModule {}
