import { Injectable, OnModuleInit } from '@nestjs/common';
import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
} from 'prom-client';

@Injectable()
export class MetricsService implements OnModuleInit {
  readonly registry = new Registry();
  readonly httpRequests: Counter<string>;
  readonly httpDuration: Histogram<string>;
  readonly httpInFlight: Gauge<string>;
  readonly consumerProcessed: Counter<string>;
  readonly consumerDuration: Histogram<string>;
  readonly consumerInFlight: Gauge<string>;
  readonly publisherConfirms: Counter<string>;
  readonly pointsAdded: Counter<string>;
  readonly pointsRolledBack: Counter<string>;
  readonly settlements: Counter<string>;
  readonly pendingRollbackOldest: Gauge<string>;
  readonly mvRefreshDuration: Histogram<string>;
  readonly mvRefreshAge: Gauge<string>;
  readonly redisCommandDuration: Histogram<string>;
  readonly redisCacheRequests: Counter<string>;
  readonly redisCacheHitRatio: Gauge<string>;
  readonly redisAvailable: Gauge<string>;
  readonly degraded: Gauge<string>;
  readonly dlqMessages: Counter<string>;
  readonly queueReady: Gauge<string>;
  readonly queueUnacked: Gauge<string>;
  readonly dbTransactionDuration: Histogram<string>;
  readonly dbPoolConnections: Gauge<string>;

  private readonly cacheTotals = new Map<string, { hits: number; total: number }>();

  constructor() {
    this.httpRequests = new Counter({ name: 'http_requests_total', help: 'HTTP requests', labelNames: ['route', 'method', 'status'], registers: [this.registry] });
    this.httpDuration = new Histogram({ name: 'http_request_duration_seconds', help: 'HTTP request duration', labelNames: ['route', 'method'], buckets: [0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1], registers: [this.registry] });
    this.httpInFlight = new Gauge({ name: 'http_in_flight_requests', help: 'In-flight HTTP requests', registers: [this.registry] });
    this.consumerProcessed = new Counter({ name: 'consumer_messages_processed_total', help: 'Consumer messages by event and status', labelNames: ['event_type', 'status'], registers: [this.registry] });
    this.consumerDuration = new Histogram({ name: 'consumer_handler_duration_seconds', help: 'Consumer handler duration', labelNames: ['event_type'], buckets: [0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1], registers: [this.registry] });
    this.consumerInFlight = new Gauge({ name: 'consumer_inflight', help: 'In-flight RabbitMQ messages', registers: [this.registry] });
    this.publisherConfirms = new Counter({ name: 'publisher_confirms_total', help: 'RabbitMQ publisher confirms', labelNames: ['status'], registers: [this.registry] });
    this.pointsAdded = new Counter({ name: 'scores_points_added_total', help: 'USD points added', labelNames: ['currency'], registers: [this.registry] });
    this.pointsRolledBack = new Counter({ name: 'scores_points_rolled_back_total', help: 'USD points rolled back', labelNames: ['reason'], registers: [this.registry] });
    this.settlements = new Counter({ name: 'bet_settlements_total', help: 'Settlement state transitions', labelNames: ['status'], registers: [this.registry] });
    this.pendingRollbackOldest = new Gauge({ name: 'pending_rollback_oldest_seconds', help: 'Age of oldest pending rollback', registers: [this.registry] });
    this.mvRefreshDuration = new Histogram({ name: 'mv_refresh_duration_seconds', help: 'Materialized view refresh duration', buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5], registers: [this.registry] });
    this.mvRefreshAge = new Gauge({ name: 'mv_refresh_age_seconds', help: 'Age of the leaderboard materialized view', registers: [this.registry] });
    this.redisCommandDuration = new Histogram({ name: 'redis_command_duration_seconds', help: 'Redis command duration', labelNames: ['command'], buckets: [0.001, 0.0025, 0.005, 0.01, 0.02, 0.05, 0.1], registers: [this.registry] });
    this.redisCacheRequests = new Counter({ name: 'redis_cache_requests_total', help: 'Cache requests by cache and outcome', labelNames: ['cache', 'result'], registers: [this.registry] });
    this.redisCacheHitRatio = new Gauge({ name: 'redis_cache_hit_ratio', help: 'Cache hit ratio by cache', labelNames: ['cache'], registers: [this.registry] });
    this.redisAvailable = new Gauge({ name: 'redis_available', help: '1 when Redis is usable or disabled by configuration, 0 when enabled but down', registers: [this.registry] });
    this.degraded = new Gauge({ name: 'service_degraded', help: 'Degraded component state (1/0)', labelNames: ['component'], registers: [this.registry] });
    this.dlqMessages = new Counter({ name: 'dlq_messages_total', help: 'Messages routed to the DLQ', labelNames: ['reason'], registers: [this.registry] });
    this.queueReady = new Gauge({ name: 'queue_messages_ready', help: 'RabbitMQ ready messages', labelNames: ['queue'], registers: [this.registry] });
    this.queueUnacked = new Gauge({ name: 'queue_messages_unacked', help: 'RabbitMQ unacknowledged messages', labelNames: ['queue'], registers: [this.registry] });
    this.dbTransactionDuration = new Histogram({ name: 'db_transaction_duration_seconds', help: 'PostgreSQL transaction duration', labelNames: ['op'], buckets: [0.001, 0.0025, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25], registers: [this.registry] });
    this.dbPoolConnections = new Gauge({ name: 'db_pool_connections', help: 'PostgreSQL pool connection counts', labelNames: ['state'], registers: [this.registry] });
  }

  onModuleInit(): void {
    collectDefaultMetrics({ register: this.registry, prefix: 'process_' });
    // A series that already exists at 0 makes the first DLQ batch an increase, not a new time series.
    for (const reason of ['contract', 'resettlement', 'retry_exhausted']) {
      this.dlqMessages.inc({ reason }, 0);
    }
  }

  recordCache(cache: string, result: 'hit' | 'miss' | 'error'): void {
    this.redisCacheRequests.inc({ cache, result });
    const current = this.cacheTotals.get(cache) ?? { hits: 0, total: 0 };
    current.total += 1;
    if (result === 'hit') current.hits += 1;
    this.cacheTotals.set(cache, current);
    this.redisCacheHitRatio.set({ cache }, current.hits / current.total);
  }
}
