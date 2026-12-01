import { ConfigService } from '@nestjs/config';
import amqp, { ChannelModel, ConfirmChannel, GetMessage } from 'amqplib';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { DropRedundantSettlementIndex1733000001000 } from '../../src/database/migrations/1733000001000-DropRedundantSettlementIndex';
import { InitialSchema1733000000000 } from '../../src/database/migrations/1733000000000-InitialSchema';
import { ScoreOrderAndStake1733000002000 } from '../../src/database/migrations/1733000002000-ScoreOrderAndStake';
import { LeaderboardService } from '../../src/leaderboard/leaderboard.service';
import { RedisCacheService } from '../../src/leaderboard/redis-cache.service';
import { DLQ_QUEUE, SETTLED_QUEUE } from '../../src/messaging/topology';
import { EventConsumerService } from '../../src/messaging/event-consumer.service';
import { RabbitMqService } from '../../src/messaging/rabbitmq.service';
import { MetricsService } from '../../src/observability/metrics.service';
import { BetEventHandlerService } from '../../src/scoring/bet-event-handler.service';
import { ExchangeRateService } from '../../src/scoring/exchange-rate.service';
import { MaintenanceService } from '../../src/scoring/maintenance.service';
import { BetSettledV1 } from '../../src/contracts/bet-settled.v1.schema';
import { UnprocessableEventError } from '../../src/common/errors';

jest.setTimeout(120_000);

const logger = {
  setContext: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as never;

function requireComposeEnv(): void {
  const databaseUrl = process.env.DATABASE_URL ?? '';
  if (!databaseUrl.includes('/scoring_test')) {
    throw new Error('Integration tests target scoring_test. Run: docker compose --profile test run --rm test');
  }
  if (process.env.QUEUE_SUFFIX !== '.test') {
    throw new Error('QUEUE_SUFFIX=.test is required so tests do not consume the app queue');
  }
  if (!process.env.RABBITMQ_URL || !process.env.RABBITMQ_MANAGEMENT_URL) {
    throw new Error('RABBITMQ_URL and RABBITMQ_MANAGEMENT_URL are required');
  }
}

async function leaderboardFor(dataSource: DataSource): Promise<LeaderboardService> {
  const metrics = new MetricsService();
  metrics.onModuleInit();
  const cache = new RedisCacheService(new ConfigService({ REDIS_ENABLED: false }), metrics, logger);
  await cache.onModuleInit();
  return new LeaderboardService(dataSource, cache);
}

async function refreshRanks(): Promise<void> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('SET ROLE mv_refresher');
    await client.query('REFRESH MATERIALIZED VIEW CONCURRENTLY player_ranks');
    await client.query(`UPDATE mv_refresh_state SET last_refreshed_at = now() WHERE mv_name = 'player_ranks'`);
    await client.query('RESET ROLE');
  } finally {
    await client.end();
  }
}

function settledEvent(overrides: Partial<BetSettledV1> = {}): BetSettledV1 {
  return {
    eventId: randomUUID(),
    betId: randomUUID(),
    playerId: randomUUID(),
    currency: 'USD',
    stake: '5.00',
    winAmount: '10.00',
    settledAt: '2026-01-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('betting_tournament compose integration', () => {
  let dataSource: DataSource;
  let handler: BetEventHandlerService;
  let rabbit: RabbitMqService;
  let publisher: ChannelModel;
  let publishChannel: ConfirmChannel;

  beforeAll(async () => {
    requireComposeEnv();
    dataSource = new DataSource({
      type: 'postgres',
      url: process.env.DATABASE_URL,
      migrations: [InitialSchema1733000000000, DropRedundantSettlementIndex1733000001000, ScoreOrderAndStake1733000002000],
      migrationsTableName: 'typeorm_migrations',
      migrationsTransactionMode: 'each',
    });
    await dataSource.initialize();
    await dataSource.runMigrations();

    const rates = new ExchangeRateService(new ConfigService({
      EXCHANGE_RATES_FILE: process.env.EXCHANGE_RATES_FILE ?? './config/exchange-rates.yaml',
    }));
    rates.onModuleInit();
    const metrics = new MetricsService();
    metrics.onModuleInit();
    const maintenance = { scheduleLeaderboardRefresh: () => undefined } as unknown as MaintenanceService;
    handler = new BetEventHandlerService(dataSource, rates, metrics, maintenance, logger);

    const config = new ConfigService({ CONSUMER_COUNT: 1, RABBITMQ_METRICS_POLL_MS: 60_000 });
    rabbit = new RabbitMqService(config, metrics, logger);
    new EventConsumerService(rabbit, handler, metrics, logger).onModuleInit();
    const readyAt = Date.now();
    while (!rabbit.isConnected) {
      if (Date.now() - readyAt > 20_000) throw new Error('RabbitMQ consumer did not connect');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    publisher = await amqp.connect(process.env.RABBITMQ_URL!);
    publishChannel = await publisher.createConfirmChannel();
  });

  afterAll(async () => {
    await rabbit?.onModuleDestroy();
    if (publishChannel) {
      await publishChannel.deleteQueue(SETTLED_QUEUE).catch(() => undefined);
      await publishChannel.deleteQueue(DLQ_QUEUE).catch(() => undefined);
    }
    await publishChannel?.close().catch(() => undefined);
    await publisher?.close().catch(() => undefined);
    if (dataSource?.isInitialized) await dataSource.destroy();
  });

  it('deduplicates the same eventId and applies a rollback once', async () => {
    const settled = settledEvent({ currency: 'EUR', stake: 5, winAmount: 10 });
    expect(await handler.handleSettled(settled)).toBe('processed');
    expect(await handler.handleSettled(settled)).toBe('duplicate');

    const before = await dataSource.query(
      'SELECT total_usd::text AS points FROM player_scores WHERE player_id = $1',
      [settled.playerId],
    );
    expect(before[0].points).toBe('10.8000');

    const rollback = {
      eventId: randomUUID(),
      betId: settled.betId,
      playerId: settled.playerId,
      reason: 'integration-test',
    };
    expect(await handler.handleRollback(rollback)).toBe('processed');
    expect(await handler.handleRollback({ ...rollback, eventId: randomUUID() })).toBe('duplicate');

    const after = await dataSource.query(
      'SELECT total_usd::text AS points FROM player_scores WHERE player_id = $1',
      [settled.playerId],
    );
    expect(after[0].points).toBe('0.0000');
  });

  it('deduplicates an assignment payload that has no eventId', async () => {
    const settled = settledEvent({ stake: '5.00', winAmount: '25.50' });
    delete settled.eventId;
    expect(await handler.handleSettled(settled)).toBe('processed');
    expect(await handler.handleSettled(settled)).toBe('duplicate');
    const rows = await dataSource.query(
      'SELECT total_usd::text AS points FROM player_scores WHERE player_id = $1',
      [settled.playerId],
    );
    expect(rows[0].points).toBe('25.5000');
  });

  it('reconciles an out-of-order rollback without crediting points', async () => {
    const rollback = {
      eventId: randomUUID(),
      betId: randomUUID(),
      playerId: randomUUID(),
      reason: 'arrived-first',
    };
    expect(await handler.handleRollback(rollback)).toBe('pending_rollback');
    expect(await handler.handleSettled(settledEvent({
      betId: rollback.betId,
      playerId: rollback.playerId,
      currency: 'EUR',
      stake: '5',
      winAmount: '100',
    }))).toBe('rolled_back_before_settlement');

    const settlements = await dataSource.query(
      'SELECT status, points_usd::text AS points, stake::text AS stake FROM bet_settlements WHERE bet_id = $1',
      [rollback.betId],
    );
    expect(settlements[0].status).toBe('rolled_back');
    expect(settlements[0].points).toBe('108.0000');
    expect(settlements[0].stake).toBe('5.0000');
    const scores = await dataSource.query(
      'SELECT count(*)::int AS count FROM player_scores WHERE player_id = $1',
      [rollback.playerId],
    );
    expect(scores[0].count).toBe(0);
  });

  it('reads top 100 and the player from the materialized view when Redis is disabled', async () => {
    const settled = settledEvent({ winAmount: '1000000.00' });
    expect(await handler.handleSettled(settled)).toBe('processed');
    await refreshRanks();

    const leaderboard = await leaderboardFor(dataSource);
    const result = await leaderboard.getLeaderboard(settled.playerId);

    expect(result.top.length).toBeLessThanOrEqual(100);
    expect(result.top).toEqual(expect.arrayContaining([
      expect.objectContaining({ playerId: settled.playerId, points: '1000000.0000' }),
    ]));
    expect(result.me).toEqual(expect.objectContaining({
      playerId: settled.playerId,
      points: '1000000.0000',
    }));
    expect(result.asOf).not.toBe(new Date(0).toISOString());
  });

  it('rejects a rollback for a different player without changing the score', async () => {
    const settled = settledEvent({ winAmount: '10.00' });
    expect(await handler.handleSettled(settled)).toBe('processed');

    await expect(handler.handleRollback({
      eventId: randomUUID(),
      betId: settled.betId,
      playerId: randomUUID(),
      reason: 'wrong-player',
    })).rejects.toThrow(UnprocessableEventError);

    const scores = await dataSource.query(
      'SELECT total_usd::text AS points FROM player_scores WHERE player_id = $1',
      [settled.playerId],
    );
    expect(scores[0].points).toBe('10.0000');
  });

  it('rejects a second settlement of the same bet and does not credit it twice', async () => {
    const settled = settledEvent({ winAmount: '10.00' });
    expect(await handler.handleSettled(settled)).toBe('processed');

    await expect(handler.handleSettled(settledEvent({
      betId: settled.betId,
      playerId: settled.playerId,
      winAmount: '99.00',
    }))).rejects.toMatchObject({ reason: 'resettlement' });

    const scores = await dataSource.query(
      'SELECT total_usd::text AS points FROM player_scores WHERE player_id = $1',
      [settled.playerId],
    );
    expect(scores[0].points).toBe('10.0000');
  });

  it('rejects a rollback that would push the score below zero and keeps the inbox clean', async () => {
    const settled = settledEvent({ winAmount: '10.00' });
    expect(await handler.handleSettled(settled)).toBe('processed');
    await dataSource.query(
      'UPDATE player_scores SET total_usd = 1.0000 WHERE player_id = $1',
      [settled.playerId],
    );

    const rollback = {
      eventId: randomUUID(),
      betId: settled.betId,
      playerId: settled.playerId,
      reason: 'would-go-negative',
    };
    await expect(handler.handleRollback(rollback)).rejects.toThrow(UnprocessableEventError);

    const scores = await dataSource.query(
      'SELECT total_usd::text AS points FROM player_scores WHERE player_id = $1',
      [settled.playerId],
    );
    const inbox = await dataSource.query(
      'SELECT count(*)::int AS count FROM processed_events WHERE event_id = $1',
      [rollback.eventId],
    );
    const settlement = await dataSource.query(
      'SELECT status FROM bet_settlements WHERE bet_id = $1',
      [settled.betId],
    );
    expect(scores[0].points).toBe('1.0000');
    expect(inbox[0].count).toBe(0);
    expect(settlement[0].status).toBe('settled');
  });

  it('rejects invalid JSON to the DLQ and keeps the queue without a message TTL', async () => {
    const user = process.env.RABBITMQ_USER ?? 'scoring';
    const password = process.env.RABBITMQ_PASSWORD ?? 'scoring_dev';
    const auth = Buffer.from(`${user}:${password}`).toString('base64');
    const queueUrl = `${process.env.RABBITMQ_MANAGEMENT_URL!.replace(/\/$/, '')}/api/queues/%2F/${encodeURIComponent(DLQ_QUEUE)}`;
    const inspected = await fetch(queueUrl, { headers: { authorization: `Basic ${auth}` } });
    expect(inspected.ok).toBe(true);
    const queue = await inspected.json() as { arguments?: Record<string, unknown> };
    expect(queue.arguments?.['x-message-ttl'] ?? null).toBeNull();

    await publishChannel.purgeQueue(DLQ_QUEUE);
    const marker = `not-json-${randomUUID()}`;
    publishChannel.sendToQueue(SETTLED_QUEUE, Buffer.from(marker), {
      persistent: true,
      contentType: 'application/json',
      messageId: marker,
    });
    await publishChannel.waitForConfirms();

    const deadline = Date.now() + 10_000;
    let dead: GetMessage | false = false;
    while (Date.now() < deadline) {
      const message = await publishChannel.get(DLQ_QUEUE, { noAck: true });
      if (message !== false && message.content.toString('utf8') === marker) {
        dead = message;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(dead).not.toBe(false);
  });

  it('subtracts points when settlement and rollback share one eventId', async () => {
    const eventId = randomUUID();
    const settled = settledEvent({ eventId, winAmount: '12.50' });
    expect(await handler.handleSettled(settled)).toBe('processed');
    expect(await handler.handleRollback({
      eventId,
      betId: settled.betId,
      playerId: settled.playerId,
      reason: 'same-event-id',
    })).toBe('processed');

    const scores = await dataSource.query(
      'SELECT total_usd::text AS points FROM player_scores WHERE player_id = $1',
      [settled.playerId],
    );
    const inbox = await dataSource.query(
      'SELECT event_type FROM processed_events WHERE bet_id = $1 ORDER BY event_type',
      [settled.betId],
    );
    expect(scores[0].points).toBe('0.0000');
    expect(inbox.map((row: { event_type: string }) => row.event_type)).toEqual(['rollback', 'settled']);
  });

  it('accepts USDT and a settledAt without a timezone, and stores the stake', async () => {
    const settled = settledEvent({
      currency: 'USDT',
      stake: '2.5',
      winAmount: '4',
      settledAt: '2026-06-01T12:30:00',
    });
    expect(await handler.handleSettled(settled)).toBe('processed');
    const rows = await dataSource.query(
      `SELECT points_usd::text AS points, stake::text AS stake, settled_at
       FROM bet_settlements WHERE bet_id = $1`,
      [settled.betId],
    );
    expect(rows[0].points).toBe('4.0000');
    expect(rows[0].stake).toBe('2.5000');
    expect(new Date(rows[0].settled_at).toISOString()).toBe('2026-06-01T12:30:00.000Z');
  });

  it('keeps a zero score out of the top and gives every zero the same last place', async () => {
    const winner = settledEvent({ winAmount: '50.00' });
    const loser = settledEvent({ winAmount: '10.00' });
    expect(await handler.handleSettled(winner)).toBe('processed');
    expect(await handler.handleSettled(loser)).toBe('processed');
    expect(await handler.handleRollback({
      eventId: randomUUID(),
      betId: loser.betId,
      playerId: loser.playerId,
      reason: 'full-rollback',
    })).toBe('processed');
    await refreshRanks();

    const leaderboard = await leaderboardFor(dataSource);
    const board = await leaderboard.getLeaderboard(loser.playerId);
    const positive = await dataSource.query(
      'SELECT count(*)::int AS count FROM player_scores WHERE total_usd > 0',
    );
    expect(board.top.find((entry) => entry.playerId === loser.playerId)).toBeUndefined();
    expect(board.top.every((entry) => Number(entry.points) > 0)).toBe(true);
    expect(board.me).toEqual(expect.objectContaining({
      playerId: loser.playerId,
      points: '0.0000',
      rank: positive[0].count + 1,
    }));
  });

  it('ranks equal positive scores by the time that score was reached', async () => {
    const earlier = settledEvent({ winAmount: '77.00' });
    const later = settledEvent({ winAmount: '77.00' });
    expect(await handler.handleSettled(earlier)).toBe('processed');
    expect(await handler.handleSettled(later)).toBe('processed');
    await dataSource.query(
      `UPDATE player_scores SET score_changed_at = '2026-01-01T00:00:00Z' WHERE player_id = $1`,
      [earlier.playerId],
    );
    await dataSource.query(
      `UPDATE player_scores SET score_changed_at = '2026-01-02T00:00:00Z' WHERE player_id = $1`,
      [later.playerId],
    );
    await refreshRanks();

    const leaderboard = await leaderboardFor(dataSource);
    const earlierBoard = await leaderboard.getLeaderboard(earlier.playerId);
    const laterBoard = await leaderboard.getLeaderboard(later.playerId);
    expect(earlierBoard.me?.points).toBe('77.0000');
    expect(laterBoard.me?.points).toBe('77.0000');
    expect(earlierBoard.me?.rank).toBeLessThan(laterBoard.me?.rank ?? 0);
  });
});
