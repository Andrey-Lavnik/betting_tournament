import { Controller, Get, Res } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { FastifyReply } from 'fastify';
import { RabbitMqService } from '../messaging/rabbitmq.service';
import { RedisCacheService } from '../leaderboard/redis-cache.service';

@Controller('health')
export class HealthController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly rabbit: RabbitMqService,
    private readonly redis: RedisCacheService,
  ) {}

  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(@Res({ passthrough: true }) reply: FastifyReply) {
    let postgres = false;
    try {
      await this.dataSource.query('SELECT 1');
      postgres = true;
    } catch { /* readiness reports dependency failure */ }

    const rabbitmq = this.rabbit.isConnected;
    const redisEnabled = this.redis.isEnabled;
    const redisHealthy = this.redis.isHealthy;
    const degraded = redisEnabled && !redisHealthy;
    const criticalReady = postgres && rabbitmq;
    const body = {
      status: criticalReady ? (degraded ? 'degraded' : 'ok') : 'not_ready',
      degraded,
      dependencies: {
        postgres,
        rabbitmq,
        redis: redisEnabled ? redisHealthy : 'disabled',
      },
    };
    reply.code(criticalReady ? 200 : 503);
    return body;
  }
}
