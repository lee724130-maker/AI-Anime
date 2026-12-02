import { Module } from '@nestjs/common';
import { CleanupService } from './cleanup.service';
import { NotifyModule } from '../notify/notify.module';

@Module({
  imports: [NotifyModule],
  providers: [CleanupService],
  exports: [CleanupService],
})
export class CleanupModule {}
