# Agent / contributor guide

## Service boundary

`betting_tournament` is the scoring bounded context only. It consumes `bet.settled` and `bet.rollback`, updates its own PostgreSQL schema, and serves the leaderboard. Do not add betting/odds/game logic, synchronous calls to Betting Engine, writes into foreign databases, UI, auth, API Gateway, Kafka, outbox, sharding, Kubernetes, or service mesh.

## Invariants

- Award points from `winAmount`, never from `stake`.
- Convert with the configured USD rate and persist the resulting `points_usd` at settlement time. Rollback must subtract this stored value; never recalculate with today's rate.
- `bet.settled` schema is strict. `eventId` is optional; without it the inbox key is `betId`. `bet.rollback` is passthrough and business logic reads only `eventId`, `betId`, `playerId`, `reason`.
- Inbox (`processed_events`) and domain writes must commit in one transaction.
- Preserve per-`betId` serialization and handle rollback-before-settlement through `pending_rollback`.
- ACK RabbitMQ only after PostgreSQL commit. Contract errors and exhausted retries go to DLQ with `nack(requeue=false)`. Transient failures are requeued and limited by the quorum delivery count. The DLQ has no message TTL.
- PostgreSQL is the source of truth. `player_ranks` is the leaderboard read model. Redis is a shared L2 cache only.
- Do not invalidate the leaderboard cache on settlement or rollback; short TTL is intentional.
- `/debug/publish` must be unavailable in production.
- Currency codes are 3–10 uppercase letters. `settledAt` without a timezone is UTC. `X-Player-Id` is optional. Leaderboard lag is about 2–4 seconds: one collapsed refresh about 2 seconds after a score change, plus the 2 second cache TTL. The 15 second cron is only the safety net. Default Compose leaves Redis and the metrics stack off; enable them with the `cache` and `observability` profiles.

## Where to change things

| Change | Files / steps |
|---|---|
| Add an event field | Update the matching Zod schema in `src/contracts/`, contract tests, README examples, and event handler only if domain semantics require it |
| Add a currency | Add a positive USD rate to `config/exchange-rates.yaml`; add conversion tests; rates load once on process start |
| Add a consumer routing key | Update `routing-keys.ts`, RabbitMQ bindings in `messaging/topology.ts`, `EventConsumerService`, schema, tests, and docs |
| Change score state | Update `BetEventHandlerService`, migration(s), integration tests, and DECISIONS.md; preserve transaction + inbox atomicity |
| Change leaderboard | Update MV migration/indexes and `LeaderboardService`; measure query plan and latency before claiming an improvement |
| Change alerting | Update Prometheus rules in `observability/prometheus/alerts.yml` and the relevant dashboard JSON |

## Local workflow

1. Start the stack with `docker compose up --build -d`.
2. Run unit and integration tests with `docker compose --profile test run --rm test`. The image build is the compile check.
3. For query/performance changes, run `npm run benchmark:db` and `k6 run perf/leaderboard.js` inside the same Compose environment; record hardware, dataset size, p50, p99, and cache hit rate in `DECISIONS.md`.
4. Inspect `/metrics`, `/health/ready`, queue state in RabbitMQ Management, and Grafana dashboards.

## Operational notes

- `DATABASE_URL` is the app DB role. `MV_REFRESH_DATABASE_URL` is the dedicated MV owner role.
- RabbitMQ exchange `bets` belongs to Betting Engine in production; the service asserts it idempotently and owns `scoring.bets.settled` plus `bets.dlx`/`scoring.bets.dlq`.
- Refresh runs once at startup, about 2 seconds after a score change, and every 15 seconds as a safety net. A PostgreSQL advisory lock lets only one replica refresh at a time.
- `processed_events` retention is 30 days. Replays older than that retention window need a controlled reconciliation/rebuild plan.
- Redis disabled by configuration is not an incident. Redis enabled but unavailable: use L1/MV and report degraded. PostgreSQL unavailable: do not claim a fresh leaderboard; the read path eventually returns `503` when cache entries expire.
- Never put business behavior inside `scripts/`, `debug`, or observability dashboards.
