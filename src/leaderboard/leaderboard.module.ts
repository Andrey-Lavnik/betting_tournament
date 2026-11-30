import { Module } from '@nestjs/common';
import { LeaderboardController } from './leaderboard.controller';
import { LeaderboardService } from './leaderboard.service';
import { RedisCacheService } from './redis-cache.service';

@Module({
  controllers: [LeaderboardController],
  providers: [LeaderboardService, RedisCacheService],
  exports: [RedisCacheService],
})
export class LeaderboardModule {}
