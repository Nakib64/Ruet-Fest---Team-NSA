import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { EventValidator } from './event-validator';
import { NightWatchController } from './night-watch.controller';
import { SessionManagerService } from './session-manager.service';

@Module({
  imports: [AiModule],
  controllers: [NightWatchController],
  providers: [EventValidator, SessionManagerService],
  exports: [SessionManagerService, EventValidator],
})
export class NightWatchModule {}
