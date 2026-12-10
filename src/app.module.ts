import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { loadConfiguration } from './config/configuration';
import { AiModule } from './modules/ai/ai.module';
import { HealthModule } from './modules/health/health.module';
import { NightWatchModule } from './modules/night-watch/night-watch.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [loadConfiguration],
      ignoreEnvFile: process.env.NODE_ENV === 'test',
    }),
    HealthModule,
    AiModule,
    NightWatchModule,
  ],
})
export class AppModule {}
