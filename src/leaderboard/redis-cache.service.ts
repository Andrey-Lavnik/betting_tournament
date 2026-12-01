import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import Redis from 'ioredis';
import { LRUCache } from 'lru-cache';
import { CircuitBreaker } from '../common/circuit-breaker';
import { MetricsService } from '../observability/metrics.service';

@Injectable()
export class RedisCacheService implements OnModuleInit, OnModuleDestroy {
  private readonly l1 = new LRUCache<string, string>({ max: 20_000 });
  private readonly breaker = new CircuitBreaker({ failureThreshold: 5, openMs: 30_000 });
  private client?: Redis;
  private enabled = false;

  constructor(
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
    private readonly logger: PinoLogger,
  ) { this.logger.setContext(RedisCacheService.name); }

  async onModuleInit(): Promise<void> {
    this.enabled = this.config.get<boolean>('REDIS_ENABLED', true);
    if (!this.enabled) {
      this.metrics.redisAvailable.set(1);
      this.metrics.degraded.set({ component: 'redis' }, 0);
      this.logger.info('Redis cache disabled by configuration; leaderboard uses L1 and the materialized view');
      return;
    }

    this.client = new Redis(this.config.getOrThrow<string>('REDIS_URL'), {
      lazyConnect: true,
      connectTimeout: this.config.get<number>('REDIS_CONNECT_TIMEOUT_MS', 500),
      commandTimeout: 500,
      maxRetriesPerRequest: 1,
      retryStrategy: (times) => Math.min(times * 100, 2_000),
    });
    this.client.on('error', (error) => this.logger.debug({ err: error }, 'Redis client error'));
    this.client.on('end', () => this.setAvailable(false));
    this.client.on('ready', () => this.setAvailable(true));
    try {
      await this.client.connect();
      await this.client.ping();
      this.setAvailable(true);
    } catch (error) {
      this.setAvailable(false);
      this.logger.warn({ err: error }, 'Redis unavailable at startup; leaderboard will use MV fallback');
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      if (this.client.status === 'ready') {
        try { await this.client.quit(); } catch { this.client.disconnect(); }
      } else {
        this.client.disconnect();
      }
    }
  }

  @Cron('*/10 * * * * *')
  async probeRedis(): Promise<void> {
    if (!this.enabled || !this.client) return;
    try {
      await this.breaker.execute(() => this.client!.ping());
      this.setAvailable(true);
    } catch (error) {
      this.setAvailable(false);
      this.logger.debug({ err: error }, 'Redis health probe failed');
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isHealthy(): boolean {
    return this.enabled && this.client?.status === 'ready' && !this.breaker.isOpen;
  }

  async getOrLoad<T>(
    cacheName: 'top100' | 'rank' | 'asof',
    key: string,
    ttlMs: number,
    loader: () => Promise<T>,
  ): Promise<T> {
    const l1 = this.l1.get(key);
    if (l1 !== undefined) {
      this.metrics.recordCache(`l1_${cacheName}`, 'hit');
      return JSON.parse(l1) as T;
    }
    this.metrics.recordCache(`l1_${cacheName}`, 'miss');

    const cached = await this.redisGet(cacheName, key);
    if (cached !== null) {
      this.l1.set(key, cached, { ttl: ttlMs });
      return JSON.parse(cached) as T;
    }

    const value = await loader();
    const serialized = JSON.stringify(value);
    this.l1.set(key, serialized, { ttl: ttlMs });
    await this.redisSet(cacheName, key, serialized, Math.max(1, Math.ceil(ttlMs / 1000)));
    return value;
  }

  private async redisGet(cacheName: string, key: string): Promise<string | null> {
    if (!this.enabled || !this.client) {
      if (this.enabled) this.metrics.recordCache(`l2_${cacheName}`, 'error');
      return null;
    }
    const started = process.hrtime.bigint();
    try {
      const value = await this.breaker.execute(() => this.client!.get(key));
      this.metrics.recordCache(`l2_${cacheName}`, value === null ? 'miss' : 'hit');
      this.setAvailable(true);
      return value;
    } catch (error) {
      this.metrics.recordCache(`l2_${cacheName}`, 'error');
      this.setAvailable(false);
      this.logger.warn({ err: error, cacheName }, 'Redis read failed; falling back to PostgreSQL MV');
      return null;
    } finally {
      this.metrics.redisCommandDuration.observe({ command: 'get' }, Number(process.hrtime.bigint() - started) / 1e9);
    }
  }

  private async redisSet(cacheName: string, key: string, value: string, ttlSeconds: number): Promise<void> {
    if (!this.enabled || !this.client) return;
    const started = process.hrtime.bigint();
    try {
      await this.breaker.execute(() => this.client!.set(key, value, 'EX', ttlSeconds));
      this.setAvailable(true);
    } catch (error) {
      this.metrics.recordCache(`l2_${cacheName}`, 'error');
      this.setAvailable(false);
      this.logger.warn({ err: error, cacheName }, 'Redis write failed; serving from L1/MV');
    } finally {
      this.metrics.redisCommandDuration.observe({ command: 'set' }, Number(process.hrtime.bigint() - started) / 1e9);
    }
  }

  private setAvailable(available: boolean): void {
    this.metrics.redisAvailable.set(available ? 1 : 0);
    this.metrics.degraded.set({ component: 'redis' }, available ? 0 : 1);
  }
}
