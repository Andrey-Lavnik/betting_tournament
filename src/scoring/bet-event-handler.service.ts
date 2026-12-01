import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { DataSource } from 'typeorm';
import { BetRollbackV1 } from '../contracts/bet-rollback.v1.schema';
import { BetSettledV1 } from '../contracts/bet-settled.v1.schema';
import { rollbackInboxId, settledInboxId } from '../contracts/inbox-id';
import { UnprocessableEventError } from '../common/errors';
import { MetricsService } from '../observability/metrics.service';
import { ExchangeRateService } from './exchange-rate.service';
import { MaintenanceService } from './maintenance.service';
import { calculateUsdPoints, formatMoney } from './score-calculator';

export type BetEventOutcome = 'processed' | 'duplicate' | 'pending_rollback' | 'rolled_back_before_settlement';

@Injectable()
export class BetEventHandlerService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly exchangeRates: ExchangeRateService,
    private readonly metrics: MetricsService,
    private readonly maintenance: MaintenanceService,
    private readonly logger: PinoLogger,
  ) { this.logger.setContext(BetEventHandlerService.name); }

  async handleSettled(event: BetSettledV1): Promise<BetEventOutcome> {
    const started = process.hrtime.bigint();
    const inboxId = settledInboxId(event);
    const rate = this.exchangeRates.rateFor(event.currency);
    const pointsUsd = calculateUsdPoints(event.winAmount, rate);
    const stake = formatMoney(event.stake);

    try {
      const outcome = await this.dataSource.transaction(async (manager) => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [event.betId]);
        const inbox = await manager.query(
          `INSERT INTO processed_events (event_id, bet_id, event_type)
           VALUES ($1, $2, 'settled')
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id`,
          [inboxId, event.betId],
        );
        if (inbox.length === 0) return 'duplicate' as const;

        const inserted = await manager.query(
          `INSERT INTO bet_settlements
             (bet_id, player_id, settled_event_id, points_usd, stake, status, settled_at)
           VALUES ($1, $2, $3, $4, $5, 'settled', $6)
           ON CONFLICT (bet_id) DO NOTHING
           RETURNING bet_id`,
          [event.betId, event.playerId, event.eventId ?? null, pointsUsd, stake, new Date(event.settledAt)],
        );

        if (inserted.length === 0) {
          const existingRows = await manager.query(
            `SELECT status, player_id FROM bet_settlements WHERE bet_id = $1 FOR UPDATE`,
            [event.betId],
          ) as Array<{ status: string; player_id: string }>;
          const existing = existingRows[0];
          if (!existing) throw new Error(`Settlement row disappeared for bet ${event.betId}`);
          if (existing.player_id !== event.playerId) {
            throw new UnprocessableEventError(`playerId mismatch for bet ${event.betId}`);
          }
          if (existing.status === 'pending_rollback') {
            await manager.query(
              `UPDATE bet_settlements
               SET status = 'rolled_back', settled_event_id = $2, points_usd = $3,
                   stake = $4, settled_at = $5, updated_at = now()
               WHERE bet_id = $1`,
              [event.betId, event.eventId ?? null, pointsUsd, stake, new Date(event.settledAt)],
            );
            return 'rolled_back_before_settlement' as const;
          }
          throw new UnprocessableEventError(
            `betId ${event.betId} already has a final settlement state (${existing.status}); re-settlement is unsupported`,
            'resettlement',
          );
        }

        await manager.query(
          `INSERT INTO player_scores (player_id, total_usd, score_changed_at)
           VALUES ($1, $2, now())
           ON CONFLICT (player_id) DO UPDATE
             SET total_usd = player_scores.total_usd + EXCLUDED.total_usd,
                 score_changed_at = CASE
                   WHEN player_scores.total_usd IS DISTINCT FROM player_scores.total_usd + EXCLUDED.total_usd
                     THEN now()
                   ELSE player_scores.score_changed_at
                 END,
                 updated_at = now()`,
          [event.playerId, pointsUsd],
        );
        return 'processed' as const;
      });

      if (outcome === 'processed') {
        this.maintenance.scheduleLeaderboardRefresh();
        this.metrics.pointsAdded.inc({ currency: event.currency }, Number(pointsUsd));
        this.metrics.settlements.inc({ status: 'settled' });
        this.logger.info({ correlation_id: inboxId, eventId: inboxId, betId: event.betId, playerId: event.playerId, points_usd: pointsUsd }, 'Bet settlement processed');
      } else if (outcome === 'rolled_back_before_settlement') {
        this.metrics.settlements.inc({ status: 'rolled_back' });
        this.logger.warn({ correlation_id: inboxId, eventId: inboxId, betId: event.betId, playerId: event.playerId, points_usd: pointsUsd }, 'Settlement arrived after rollback; no points credited');
      }
      if (outcome === 'duplicate') {
        this.logger.debug({ correlation_id: inboxId, eventId: inboxId, betId: event.betId }, 'Duplicate settled event ignored');
      }
      return outcome;
    } finally {
      this.metrics.dbTransactionDuration.observe({ op: 'settled' }, Number(process.hrtime.bigint() - started) / 1e9);
    }
  }

  async handleRollback(event: BetRollbackV1): Promise<BetEventOutcome> {
    const started = process.hrtime.bigint();
    const inboxId = rollbackInboxId(event);
    let rolledBackPoints = '0.0000';
    try {
      const outcome = await this.dataSource.transaction(async (manager) => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [event.betId]);
        const inbox = await manager.query(
          `INSERT INTO processed_events (event_id, bet_id, event_type)
           VALUES ($1, $2, 'rollback')
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id`,
          [inboxId, event.betId],
        );
        if (inbox.length === 0) return 'duplicate' as const;

        const rows = await manager.query(
          `SELECT status, points_usd::text AS points_usd, player_id
           FROM bet_settlements WHERE bet_id = $1 FOR UPDATE`,
          [event.betId],
        ) as Array<{ status: string; points_usd: string | null; player_id: string }>;
        const settlement = rows[0];

        if (!settlement) {
          await manager.query(
            `INSERT INTO bet_settlements
               (bet_id, player_id, status, rolled_back_at, rollback_reason)
             VALUES ($1, $2, 'pending_rollback', now(), $3)`,
            [event.betId, event.playerId, event.reason ?? null],
          );
          return 'pending_rollback' as const;
        }

        if (settlement.player_id !== event.playerId) {
          throw new UnprocessableEventError(`playerId mismatch for rollback of bet ${event.betId}`);
        }
        if (settlement.status === 'rolled_back' || settlement.status === 'pending_rollback') {
          return 'duplicate' as const;
        }
        if (settlement.status !== 'settled' || settlement.points_usd === null) {
          throw new UnprocessableEventError(`Unsupported settlement state '${settlement.status}' for bet ${event.betId}`);
        }

        const updatedScores = await manager.query(
          `UPDATE player_scores
           SET total_usd = total_usd - $2::numeric,
               score_changed_at = CASE
                 WHEN total_usd IS DISTINCT FROM total_usd - $2::numeric THEN now()
                 ELSE score_changed_at
               END,
               updated_at = now()
           WHERE player_id = $1 AND total_usd >= $2::numeric
           RETURNING player_id`,
          [event.playerId, settlement.points_usd],
        );
        if (rowsAffected(updatedScores) === 0) {
          throw new UnprocessableEventError(`Rollback would make player ${event.playerId} score negative or score row is missing`);
        }

        await manager.query(
          `UPDATE bet_settlements
           SET status = 'rolled_back', rolled_back_at = now(), rollback_reason = $2, updated_at = now()
           WHERE bet_id = $1`,
          [event.betId, event.reason ?? null],
        );
        rolledBackPoints = settlement.points_usd;
        return 'processed' as const;
      });

      if (outcome === 'processed') {
        this.maintenance.scheduleLeaderboardRefresh();
        this.metrics.pointsRolledBack.inc({ reason: event.reason ? 'provided' : 'unspecified' }, Number(rolledBackPoints));
        this.metrics.settlements.inc({ status: 'rolled_back' });
        this.logger.info({ correlation_id: inboxId, eventId: inboxId, betId: event.betId, playerId: event.playerId, points_usd: rolledBackPoints }, 'Bet rollback processed');
      } else if (outcome === 'pending_rollback') {
        this.metrics.settlements.inc({ status: 'pending_rollback' });
        this.logger.warn({ correlation_id: inboxId, eventId: inboxId, betId: event.betId, playerId: event.playerId }, 'Rollback arrived before settlement; recorded as pending');
      }
      return outcome;
    } finally {
      this.metrics.dbTransactionDuration.observe({ op: 'rollback' }, Number(process.hrtime.bigint() - started) / 1e9);
    }
  }
}

/** TypeORM returns UPDATE and DELETE as [rows, rowCount]. INSERT and SELECT come back as rows. */
export function rowsAffected(result: unknown): number {
  if (Array.isArray(result) && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[1];
  }
  return Array.isArray(result) ? result.length : 0;
}
