import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { MessagingModule } from '../messaging/messaging.module';
import { LeaderboardModule } from '../leaderboard/leaderboard.module';

@Module({ imports: [MessagingModule, LeaderboardModule], controllers: [HealthController] })
export class HealthModule {}
