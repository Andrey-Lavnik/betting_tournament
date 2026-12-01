import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CircuitBreaker } from '../common/circuit-breaker';
import { RedisCacheService } from './redis-cache.service';

export type LeaderboardEntry = {
  playerId: string;
  points: string;
  rank: number;
};

const SNAPSHOT_TTL_MS = 2_000;

@Injectable()
export class LeaderboardService {
  private readonly postgresReadBreaker = new CircuitBreaker({ failureThreshold: 5, openMs: 30_000 });

  constructor(
    private readonly dataSource: DataSource,
    private readonly cache: RedisCacheService,
  ) {}

  async getLeaderboard(playerId?: string): Promise<{
    asOf: string;
    top: LeaderboardEntry[];
    me: LeaderboardEntry | null;
  }> {
    try {
      const asOf = await this.cache.getOrLoad<string>(
        'asof',
        'lb:asof',
        SNAPSHOT_TTL_MS,
        () => this.postgresReadBreaker.execute(() => this.readAsOf()),
      );
      const topPromise = this.cache.getOrLoad<LeaderboardEntry[]>(
        'top100',
        `lb:top100:${asOf}`,
        SNAPSHOT_TTL_MS,
        () => this.postgresReadBreaker.execute(() => this.readTop()),
      );

      if (!playerId) {
        return { asOf, top: await topPromise, me: null };
      }

      const rankPromise = this.cache.getOrLoad<LeaderboardEntry | null>(
        'rank',
        `lb:rank:${asOf}:${playerId}`,
        SNAPSHOT_TTL_MS,
        () => this.postgresReadBreaker.execute(() => this.readRank(playerId)),
      );
      const [top, ranked] = await Promise.all([topPromise, rankPromise]);
      const fromTop = top.find((entry) => entry.playerId === playerId);
      return { asOf, top, me: fromTop ?? ranked };
    } catch (error) {
      throw new ServiceUnavailableException('Leaderboard read path is temporarily unavailable', { cause: error });
    }
  }

  private async readAsOf(): Promise<string> {
    const rows = await this.dataSource.query(
      `SELECT last_refreshed_at FROM mv_refresh_state WHERE mv_name = 'player_ranks'`,
    ) as Array<{ last_refreshed_at: Date | string }>;
    const refreshedAt = rows[0]?.last_refreshed_at;
    if (!refreshedAt) return new Date(0).toISOString();
    return refreshedAt instanceof Date ? refreshedAt.toISOString() : new Date(refreshedAt).toISOString();
  }

  private async readTop(): Promise<LeaderboardEntry[]> {
    const rows = await this.dataSource.query(
      `SELECT player_id, total_usd::text AS points, rank
       FROM player_ranks
       WHERE total_usd > 0
       ORDER BY rank ASC
       LIMIT 100`,
    ) as Array<{ player_id: string; points: string; rank: number }>;
    return rows.map((row) => ({ playerId: row.player_id, points: row.points, rank: Number(row.rank) }));
  }

  private async readRank(playerId: string): Promise<LeaderboardEntry | null> {
    const rows = await this.dataSource.query(
      `SELECT player_id, total_usd::text AS points, rank
       FROM player_ranks WHERE player_id = $1 LIMIT 1`,
      [playerId],
    ) as Array<{ player_id: string; points: string; rank: number }>;
    const row = rows[0];
    return row ? { playerId: row.player_id, points: row.points, rank: Number(row.rank) } : null;
  }
}
