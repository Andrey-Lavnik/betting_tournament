import { Controller, Get, Headers, BadRequestException, Res } from '@nestjs/common';
import { FastifyReply } from 'fastify';
import { z } from 'zod';
import { LeaderboardService } from './leaderboard.service';

const playerIdSchema = z.string().uuid();

@Controller('leaderboard')
export class LeaderboardController {
  constructor(private readonly leaderboard: LeaderboardService) {}

  @Get()
  async getLeaderboard(
    @Headers('x-player-id') playerId: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (playerId && !playerIdSchema.safeParse(playerId).success) {
      throw new BadRequestException('X-Player-Id must be a UUID');
    }
    try {
      return await this.leaderboard.getLeaderboard(playerId);
    } catch (error) {
      reply.header('Retry-After', '5');
      throw error;
    }
  }
}
