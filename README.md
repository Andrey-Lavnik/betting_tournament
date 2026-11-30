# betting_tournament

**Scoring Service** на NestJS + Fastify, PostgreSQL 17, RabbitMQ 4 и Redis 7. Сервис потребляет события расчёта ставок, ведёт денежный агрегат очков в USD и предоставляет лидерборд. Betting Engine, UI и турнирная бизнес-логика находятся за пределами этого bounded context.

## Что реализовано

- `bet.settled` v1: начисляет `winAmount × exchangeRate`, округляя USD до 4 знаков. `stake` обязателен в контракте, но не участвует в начислении.
- `bet.rollback` v1: списывает сохранённое в `bet_settlements.points_usd` значение; текущий курс и денежные поля rollback-события не используются.
- At-least-once delivery: inbox (`processed_events`) и доменная запись обновляются в одной PostgreSQL-транзакции.
- Out-of-order rollback: состояние `pending_rollback`; при последующем settlement сумма фиксируется, но не начисляется.
- `GET /leaderboard`: top-100, позиция игрока из `X-Player-Id`, `asOf` materialized view.
- Redis shared L2 + process-local LRU L1. PostgreSQL materialized view остаётся read model и источником истины для leaderboard.
- Confirm publisher, quorum queue, DLX/DLQ, retry delivery limit, health checks, Prometheus metrics, Grafana dashboards и Alertmanager rules.
- Debug publisher отключён ответом `404` при `NODE_ENV=production`.

## Архитектура

```text
Betting Engine
    │
    │ topic exchange: bets
    │ bet.settled / bet.rollback
    ▼
RabbitMQ quorum queue: scoring.bets.settled
    │ consumer (prefetch=20, ack after commit)
    ▼
NestJS scoring domain
    │  ├─ inbox: processed_events
    │  ├─ state machine: bet_settlements
    │  └─ aggregate: player_scores
    ▼
PostgreSQL 17 ────────────────┐
    │                         │
    │ REFRESH CONCURRENTLY    │ transactional updates
    ▼                         │
player_ranks (materialized view)
    │                         │
    └── leaderboard reads ◄───┘
             │
        LRU L1 → Redis L2 → MV
             │
        GET /leaderboard
```

Один bounded context и один deployable NestJS application. Consumer, publisher, debug controller и HTTP API — модули одного сервиса, а не отдельные микросервисы. PostgreSQL хранит доменное состояние; RabbitMQ обеспечивает доставку; Redis — исключительно shared cache.

## Быстрый запуск

Требования: Docker Compose v2 и доступ к registry для загрузки образов/npm-пакетов.

```bash
docker compose up --build -d
```

Compose сам задаёт переменные приложения. `.env.example` нужен только если хочется переопределить их с хоста. Node на хосте для запуска и проверки не нужен.

Проверить готовность:

```bash
curl http://localhost:3000/health/live
curl http://localhost:3000/health/ready
```

`/health/ready` вернёт `200` при доступных PostgreSQL и RabbitMQ. Redis — необязательная зависимость read path: при его недоступности ответ остаётся `200`, поле `degraded` будет `true`, чтение перейдёт к materialized view.

### Проверка начисления и rollback

Для примера используется один игрок и одна ставка. Все UUID должны быть валидными.

```bash
curl -X POST http://localhost:3000/debug/publish \
  -H 'content-type: application/json' \
  -d '{
    "routingKey": "bet.settled",
    "payload": {
      "eventId": "4bf9e3f0-2899-4c0c-9fb0-0445674f6c6d",
      "betId": "c5b62a94-6e8d-4c87-9575-97332230dd7a",
      "playerId": "9f9af7e9-46d3-4f90-bd4a-caf9d024f704",
      "currency": "USD",
      "stake": 10,
      "winAmount": 25.5,
      "settledAt": "2026-01-01T10:00:00.000Z"
    }
  }'
```

Начисление появляется в `player_scores` сразу после commit. `GET /leaderboard` читает materialized view: первый refresh идёт при старте процесса, дальше каждые 15 секунд. Пока view не обновилась, `me` будет `null`. Повтори запрос, пока в ответе не будет `25.5000` (это не дольше одного интервала refresh плюс 2 секунды кэша):

```bash
for _ in 1 2 3 4 5 6 7 8 9 10; do
  body=$(curl -sS http://localhost:3000/leaderboard \
    -H 'X-Player-Id: 9f9af7e9-46d3-4f90-bd4a-caf9d024f704') || body=""
  printf '%s\n' "$body"
  printf '%s' "$body" | grep -q '"points": "25.5000"' && break
  sleep 2
done
```

Топ и позиция в одном ответе относятся к одному `asOf`. Отправить rollback:

```bash
curl -X POST http://localhost:3000/debug/publish \
  -H 'content-type: application/json' \
  -d '{
    "routingKey": "bet.rollback",
    "payload": {
      "eventId": "d2e8de20-92d7-493a-a9c2-66edbaf27d65",
      "betId": "c5b62a94-6e8d-4c87-9575-97332230dd7a",
      "playerId": "9f9af7e9-46d3-4f90-bd4a-caf9d024f704",
      "reason": "manual-test"
    }
  }'
```

Повтори тот же `GET`, пока `me.points` не станет `0.0000`: view обновится на следующем refresh, кэш этого поколения живёт 2 секунды. Строка агрегата сохраняется, поэтому игрок с нулевым балансом может остаться в нижней части materialized view.

### Сгенерировать тестовый поток

```bash
docker compose exec app npm run seed
```

По умолчанию publisher отправит 10 000 `bet.settled` для 1 000 игроков и 500 `bet.rollback` (5%). Можно изменить объём:

```bash
docker compose exec -e SEED_COUNT=100000 -e SEED_PLAYERS=10000 app npm run seed
```

Seed отправляет события в RabbitMQ напрямую, через persistent delivery и publisher confirms. Это test producer, не часть доменной логики сервиса.

## HTTP API

### `GET /leaderboard`

Заголовок `X-Player-Id` необязателен. Если задан, должен содержать UUID.

Пример ответа:

```json
{
  "asOf": "2026-11-30T15:00:00.000Z",
  "top": [
    { "playerId": "9f9af7e9-46d3-4f90-bd4a-caf9d024f704", "points": "25.5000", "rank": 1 }
  ],
  "me": {
    "playerId": "9f9af7e9-46d3-4f90-bd4a-caf9d024f704",
    "points": "25.5000",
    "rank": 1
  }
}
```

`top` содержит не более 100 записей. `me` — объект позиции игрока или `null`, если игрок ещё не имеет начислений/не найден. `points` сериализуется строкой, чтобы не терять точность `NUMERIC(20,4)`. `asOf` — timestamp последнего успешного refresh `player_ranks`, а не время HTTP-запроса.

Ошибки: `400` для некорректного `X-Player-Id`; `503` при недоступности leaderboard read path/открытом PostgreSQL breaker.

### `POST /debug/publish`

Доступен только вне production. Запрос:

```json
{
  "routingKey": "bet.settled",
  "payload": {
    "eventId": "4bf9e3f0-2899-4c0c-9fb0-0445674f6c6d",
    "betId": "c5b62a94-6e8d-4c87-9575-97332230dd7a",
    "playerId": "9f9af7e9-46d3-4f90-bd4a-caf9d024f704",
    "currency": "EUR",
    "stake": 10,
    "winAmount": 25.5,
    "settledAt": "2026-01-01T10:00:00.000Z"
  }
}
```

Сервис валидирует payload Zod-контрактом до публикации и отвечает только после publisher confirm. В production этот маршрут возвращает `404`.

### Health and metrics

| Endpoint | Назначение |
|---|---|
| `GET /health/live` | Liveness процесса, без проверки внешних зависимостей |
| `GET /health/ready` | PostgreSQL + RabbitMQ; Redis отражается как `degraded` |
| `GET /metrics` | Prometheus metrics |

## Event contracts

Exchange `bets` — topic, предполагается внешним владельцем Betting Engine. Сервис объявляет exchange идемпотентно при подключении (в тестовом стенде он создаётся локально).

| Routing key | Contract | Extra fields | Семантика |
|---|---|---|---|
| `bet.settled` | `bet-settled.v1` | запрещены (`strict`) | `winAmount × rate(currency)` |
| `bet.rollback` | `bet-rollback.v1` | допускаются (`passthrough`) | списание зафиксированного `points_usd` |

В `bet.settled` обязательны `betId`, `playerId`, `currency`, `stake`, `winAmount`, `settledAt`. `betId` и `playerId` — UUID; другой формат идентификатора — contract error и DLQ, а для заголовка `X-Player-Id` — ответ `400`. `eventId` необязателен: схема ТЗ его не содержит, и без него ключ дедупликации — `betId`. `stake` и `winAmount` принимаются числом или десятичной строкой. В rollback обязательны `betId` и `playerId`; `eventId` и `reason` необязательны. Без `eventId` ключ rollback — стабильный UUID от `betId`, отдельный от ключа settlement. Поля `currency`, `stake`, `winAmount` из rollback не используются.

Курсы задаются в `config/exchange-rates.yaml` как USD за одну единицу валюты. Справочник загружается один раз при старте; неизвестная валюта — contract error и DLQ.

## State machine и доставка

```text
                 bet.settled
   (no row) ───────────────────────► settled ─── bet.rollback ───► rolled_back
      ▲                                  │
      │                                  │ duplicate settle: no second credit
      │                                  ▼
      └──── rollback first ───── pending_rollback
                                         │
                                         └── bet.settled ───────► rolled_back
                                               (no credit)
```

Каждое сообщение обрабатывается в транзакции:

1. PostgreSQL transaction advisory lock по `betId` сериализует конкурирующие settled/rollback.
2. `INSERT processed_events ... ON CONFLICT DO NOTHING` дедуплицирует inbox-ключ (`eventId`, либо `betId` / производный ключ rollback, если `eventId` нет).
3. Изменение `bet_settlements` и `player_scores` происходит в той же транзакции.
4. RabbitMQ ACK отправляется только после commit.

Транзиентная ошибка — `nack(requeue=true)`; quorum queue ограничивает число доставок через `x-delivery-limit=3` и отправляет poison message в DLQ. Contract error сразу отправляется в DLQ через `nack(requeue=false)`. Domain anomaly `rollback` до settlement не считается ошибкой доставки: она хранится как `pending_rollback` и мониторится отдельной метрикой.

## Данные и индексы

DDL находится в TypeORM migration `src/database/migrations/1733000000000-InitialSchema.ts`:

- `player_scores`: агрегат USD-поинтов, `NUMERIC(20,4)`, non-negative check, leaderboard covering index, настроенный fillfactor/autovacuum.
- `bet_settlements`: одна доменная запись на `betId`; фиксирует исходную USD-сумму, settlement/rollback status и timestamp.
- `processed_events`: inbox по уникальному ключу события, retention 30 дней.
- `mv_refresh_state`: timestamp последнего refresh.
- `player_ranks`: materialized view с детерминированным rank и индексами для top-100 и lookup игрока.

Отдельная роль `mv_refresher` владеет materialized view и выполняет `REFRESH MATERIALIZED VIEW CONCURRENTLY` при старте и далее каждые 15 секунд. PostgreSQL advisory lock не даёт нескольким репликам обновлять одну MV одновременно.

## Запуск тестов

Тесты идут в том же Compose, против базы `scoring_test` и очереди с суффиксом `.test`. Они не делят данные и очередь с `app`.

```bash
docker compose --profile test run --rm test
```

Команда внутри образа: `npm test`, затем `npm run test:integration`. Сборка приложения проверяется на этапе `docker compose up --build`.

## Нагрузочное тестирование и планы запросов

Скрипт `scripts/benchmark-db.ts` наполняет `player_scores` заданным количеством записей (по умолчанию 100k), обновляет MV, выполняет baseline `COUNT(*)` vs MV top/rank и выводит p50/p99 вместе с `EXPLAIN (ANALYZE, BUFFERS)`. Он работает только с пустой БД и после прогона удаляет тестовые строки. Запускай его только на отдельной disposable benchmark DB: он требует явный `BENCHMARK_ALLOW_RESET=true` и откажется работать, если в scoring-таблицах уже есть данные:

```bash
docker compose exec -e BENCHMARK_ALLOW_RESET=true -e BENCHMARK_PLAYERS=1000000 -e BENCHMARK_REPETITIONS=300 app npm run benchmark:db
```

k6 сценарий на 5 000 запросов/сек:

```bash
k6 run -e RATE=5000 -e DURATION=60s \
  -e BASE_URL=http://localhost:3000 \
  -e PLAYER_ID=9f9af7e9-46d3-4f90-bd4a-caf9d024f704 perf/leaderboard.js
```

Порог в сценарии — p99 < 20 мс. Это цель, а не уже измеренный результат. На локальной машине для проверки самого сценария снизь `RATE`. Метрики и latency нужно снимать на той машине, где крутится Compose, и записывать в `DECISIONS.md` как есть. Пока прогона нет, таблица в DECISIONS остаётся пустой: оценочные p50/p99 туда не подставляются.

## Observability endpoints

| UI / endpoint | Local URL |
|---|---|
| NestJS API | http://localhost:3000 |
| Grafana (admin/admin) | http://localhost:3001 |
| Prometheus | http://localhost:9090 |
| Alertmanager | http://localhost:9093 |
| RabbitMQ Management (scoring/scoring_dev) | http://localhost:15672 |

Provisioned Grafana dashboards: **Overview**, **Domain**, **Infrastructure**, **Alerts**. Prometheus rules — `observability/prometheus/alerts.yml`. Alertmanager receiver в Compose — локальная webhook-заглушка `127.0.0.1:9999`; для реального окружения её нужно заменить на Slack/Telegram/email relay.

## Out of scope

Odds, матчи, расчёт исходов, betting engine, аутентификация, tournament UI, API Gateway, Kafka, sharding, outbox, Kubernetes и service mesh. Redis не является source of truth и не используется как замена MV.
