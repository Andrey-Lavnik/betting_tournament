import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Pool, PoolClient } from 'pg';
import { DataSource } from 'typeorm';
import { MetricsService } from '../observability/metrics.service';

const SCORE_REFRESH_DELAY_MS = 2_000;

@Injectable()
export class MaintenanceService implements OnModuleInit, OnModuleDestroy {
  private readonly refreshPool: Pool;
  private pendingRefresh: NodeJS.Timeout | undefined;

  constructor(
    config: ConfigService,
    private readonly dataSource: DataSource,
    private readonly metrics: MetricsService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(MaintenanceService.name);
    this.refreshPool = new Pool({
      connectionString: config.getOrThrow<string>('MV_REFRESH_DATABASE_URL'),
      max: 2,
      connectionTimeoutMillis: 1_000,
      statement_timeout: 60_000,
    });
  }

  onModuleInit(): void {
    void this.refreshLeaderboardView();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pendingRefresh) clearTimeout(this.pendingRefresh);
    this.pendingRefresh = undefined;
    await this.refreshPool.end();
  }

  /** One refresh for a burst of score changes. It runs after commit, never inside the bet transaction. */
  scheduleLeaderboardRefresh(): void {
    if (this.pendingRefresh) return;
    this.pendingRefresh = setTimeout(() => {
      this.pendingRefresh = undefined;
      void this.refreshLeaderboardView();
    }, SCORE_REFRESH_DELAY_MS);
    this.pendingRefresh.unref();
  }

  @Cron('*/15 * * * * *')
  async refreshLeaderboardView(): Promise<void> {
    const started = process.hrtime.bigint();
    let client: PoolClient | undefined;
    let locked = false;
    try {
      client = await this.refreshPool.connect();
      const lock = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(73310422) AS locked',
      );
      locked = Boolean(lock.rows[0]?.locked);
      if (!locked) return;

      // REFRESH CONCURRENTLY must run outside an explicit transaction.
      await client.query('REFRESH MATERIALIZED VIEW CONCURRENTLY player_ranks');
      await client.query(
        `UPDATE mv_refresh_state SET last_refreshed_at = now() WHERE mv_name = 'player_ranks'`,
      );
      this.logger.debug('player_ranks refreshed');
    } catch (error) {
      this.logger.error({ err: error }, 'Leaderboard MV refresh failed');
    } finally {
      if (client) {
        if (locked) {
          try { await client.query('SELECT pg_advisory_unlock(73310422)'); } catch { /* connection may be broken */ }
          this.metrics.mvRefreshDuration.observe({}, Number(process.hrtime.bigint() - started) / 1e9);
        }
        client.release();
      }
      await this.updateRefreshAge();
    }
  }

  @Cron('*/10 * * * * *')
  updateDbPoolMetrics(): void {
    const driver = this.dataSource.driver as unknown as { master?: { totalCount?: number; idleCount?: number; waitingCount?: number } };
    const pool = driver.master;
    if (!pool) return;
    const total = pool.totalCount ?? 0;
    const idle = pool.idleCount ?? 0;
    this.metrics.dbPoolConnections.set({ state: 'used' }, Math.max(0, total - idle));
    this.metrics.dbPoolConnections.set({ state: 'idle' }, idle);
    this.metrics.dbPoolConnections.set({ state: 'waiting' }, pool.waitingCount ?? 0);
  }

  @Cron('*/30 * * * * *')
  async updatePendingRollbackMetric(): Promise<void> {
    try {
      const rows = await this.dataSource.query(
        `SELECT COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at))), 0)::float AS oldest_seconds
         FROM bet_settlements WHERE status = 'pending_rollback'`,
      ) as Array<{ oldest_seconds: number }>;
      const age = Number(rows[0]?.oldest_seconds ?? 0);
      this.metrics.pendingRollbackOldest.set(age);
      if (age > 300) this.logger.warn({ oldest_seconds: age }, 'Pending rollback is older than five minutes');
    } catch (error) {
      this.logger.warn({ err: error }, 'Could not refresh pending rollback metric');
    }
  }

  @Cron('0 20 3 * * *')
  async purgeProcessedEvents(): Promise<void> {
    try {
      let deleted = 0;
      let totalDeleted = 0;
      do {
        const rows = await this.dataSource.query(`
          WITH batch AS (
            SELECT event_id FROM processed_events
            WHERE processed_at < now() - interval '30 days'
            ORDER BY processed_at LIMIT 10000
          )
          DELETE FROM processed_events p USING batch b
          WHERE p.event_id = b.event_id
          RETURNING p.event_id
        `) as unknown[];
        deleted = rows.length;
        totalDeleted += deleted;
      } while (deleted === 10_000);
      this.logger.info({ deleted: totalDeleted }, 'Old processed event inbox rows purged');
    } catch (error) {
      this.logger.error({ err: error }, 'Processed event retention job failed');
    }
  }

  private async updateRefreshAge(): Promise<void> {
    try {
      const rows = await this.dataSource.query(
        `SELECT COALESCE(EXTRACT(EPOCH FROM (now() - last_refreshed_at)), 0)::float AS age
         FROM mv_refresh_state WHERE mv_name = 'player_ranks'`,
      ) as Array<{ age: number }>;
      this.metrics.mvRefreshAge.set(Number(rows[0]?.age ?? 0));
    } catch (error) {
      this.logger.debug({ err: error }, 'Could not update MV refresh age metric');
    }
  }
}
