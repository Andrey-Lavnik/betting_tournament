# betting_tournament

**Scoring Service** на NestJS + Fastify, PostgreSQL 17 и RabbitMQ 4. Redis 7 — общий L2-кэш для реального режима и в обычный Compose не входит. Сервис потребляет события расчёта ставок, ведёт денежный агрегат очков в USD и предоставляет лидерборд. Betting Engine, UI и турнирная бизнес-логика находятся за пределами этого bounded context.

## Что реализовано

- `bet.settled` v1: начисляет `winAmount × exchangeRate`, округляя USD до 4 знаков. `stake` обязателен в контракте, сохраняется в `bet_settlements` и не участвует в начислении.
- `bet.rollback` v1: списывает сохранённое в `bet_settlements.points_usd` значение; текущий курс и денежные поля rollback-события не используются.
- At-least-once delivery: inbox (`processed_events`) и доменная запись обновляются в одной PostgreSQL-транзакции.
- Out-of-order rollback: состояние `pending_rollback`; при последующем settlement сумма фиксируется, но не начисляется.
- `GET /leaderboard`: top-100 только с положительным счётом, позиция игрока из необязательного `X-Player-Id`, `asOf` materialized view. `points` — строка с 4 знаками.
- Process-local LRU L1. Redis shared L2 включается профилем `cache`. PostgreSQL materialized view остаётся read model и источником истины для leaderboard.
- Confirm publisher, quorum queue, DLX/DLQ, retry delivery limit, health checks. Prometheus, Grafana и Alertmanager лежат в репозитории и поднимаются профилем `observability`.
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

Один bounded context и один deployable NestJS application. Consumer, publisher, debug controller и HTTP API — модули одного сервиса, а не отдельные микросервисы. PostgreSQL хранит доменное состояние; RabbitMQ обеспечивает доставку; Redis, когда включён, — исключительно shared cache.

## Быстрый запуск

Требования: Docker Compose v2 и доступ к registry для загрузки образов/npm-пакетов.

```bash
docker compose up --build -d
```

Redis и стек метрик в этот запуск не входят. Для реального режима:

```bash
REDIS_ENABLED=true docker compose --profile cache up --build -d
docker compose --profile observability up --build -d
```

`REDIS_ENABLED=true` без профиля `cache` оставляет приложение без Redis: readiness станет `degraded`, чтение уйдёт в L1 и materialized view. Webhook Alertmanager в профиле `observability` — заглушка, доставки нет.

Compose сам задаёт переменные приложения. `.env.example` нужен только если хочется переопределить их с хоста. Node на хосте для запуска и проверки не нужен.

Проверить готовность:

```bash
curl http://localhost:3000/health/live
curl http://localhost:3000/health/ready
```

`/health/ready` вернёт `200` при доступных PostgreSQL и RabbitMQ. Выключенный конфигом Redis не делает ответ `degraded`: в зависимостях будет `redis: "disabled"`. Если Redis включён и недоступен, ответ остаётся `200`, `degraded` будет `true`, чтение перейдёт к L1 и materialized view.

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

Начисление появляется в `player_scores` сразу после commit. `GET /leaderboard` читает materialized view. После изменения счёта refresh ставится примерно через 2 секунды, пачка событий схлопывается в один refresh. Крон раз в 15 секунд остаётся страховкой. Пока view не обновилась, `me` будет `null`. Повтори запрос, пока в ответе не будет `25.5000` (обычно это 2–4 секунды: refresh плюс TTL кэша):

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

Повтори тот же `GET`, пока `me.points` не станет `0.0000`: view обновится на отложенном refresh, кэш этого поколения живёт 2 секунды. Строка агрегата сохраняется. Игрок с нулём не попадает в топ-100. В `me` все нулевые счета делят одно последнее место: число игроков с положительным счётом плюс один.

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

Заголовок `X-Player-Id` необязателен. Без него в ответе есть топ и `me: null`. Если заголовок задан, это UUID; другой формат — `400`.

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

`top` содержит не более 100 записей и только положительные счета. При равенстве очков выше тот, кто раньше пришёл к текущей сумме. `me` — объект позиции игрока или `null`, если игрок ещё не имеет строки счёта. `points` сериализуется строкой с 4 знаками, чтобы не терять точность `NUMERIC(20,4)`. `asOf` — timestamp последнего успешного refresh `player_ranks`, а не время HTTP-запроса.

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
| `GET /health/ready` | PostgreSQL + RabbitMQ; выключенный Redis — `disabled`, недоступный включённый Redis — `degraded` |
| `GET /metrics` | Prometheus metrics |

## Event contracts

Exchange `bets` — topic, предполагается внешним владельцем Betting Engine. Сервис объявляет exchange идемпотентно при подключении (в тестовом стенде он создаётся локально).

| Routing key | Contract | Extra fields | Семантика |
|---|---|---|---|
| `bet.settled` | `bet-settled.v1` | запрещены (`strict`) | `winAmount × rate(currency)` |
| `bet.rollback` | `bet-rollback.v1` | допускаются (`passthrough`) | списание зафиксированного `points_usd` |

В `bet.settled` обязательны `betId`, `playerId`, `currency`, `stake`, `winAmount`, `settledAt`. `betId` и `playerId` — UUID; другой формат идентификатора — contract error и DLQ, а для заголовка `X-Player-Id` — ответ `400`. `eventId` необязателен и обозначает одно сообщение, а не одну ставку. Без него ключ дедупликации settlement — `betId`. Ключ rollback всегда другой UUID: от `eventId`, если он есть, иначе от `betId`. Поэтому один и тот же `eventId` на начислении и откате не гасит откат. `stake` и `winAmount` принимаются числом или десятичной строкой. `settledAt` — ISO-8601; без таймзоны значение читается как UTC, переданное смещение сохраняется. Код валюты — от 3 до 10 заглавных букв, например `USD` или `USDT`. В rollback обязательны `betId` и `playerId`; `eventId` и `reason` необязательны. Поля `currency`, `stake`, `winAmount` из rollback не используются.

Курсы задаются в `config/exchange-rates.yaml` как USD за одну единицу валюты. Справочник загружается один раз при старте; неизвестная валюта — contract error и DLQ. `USDT` в файле — курс из конфига, не рыночная котировка.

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
2. `INSERT processed_events ... ON CONFLICT DO NOTHING` дедуплицирует inbox-ключ. У settlement это `eventId` или `betId`. У rollback это всегда отдельный ключ, даже если `eventId` совпал с начислением.
3. Изменение `bet_settlements` и `player_scores` происходит в той же транзакции.
4. RabbitMQ ACK отправляется только после commit.

Транзиентная ошибка — `nack(requeue=true)`; quorum queue ограничивает число доставок через `x-delivery-limit=3` и отправляет poison message в DLQ. Contract error сразу отправляется в DLQ через `nack(requeue=false)`. Domain anomaly `rollback` до settlement не считается ошибкой доставки: она хранится как `pending_rollback` и мониторится отдельной метрикой.

## Данные и индексы

DDL находится в TypeORM migrations `src/database/migrations/`.

- `player_scores`: агрегат USD-поинтов, `NUMERIC(20,4)`, non-negative check, `score_changed_at`, индекс порядка лидерборда, настроенный fillfactor/autovacuum.
- `bet_settlements`: одна доменная запись на `betId`; фиксирует исходную USD-сумму, `stake`, settlement/rollback status и timestamp.
- `processed_events`: inbox по уникальному ключу события, retention 30 дней.
- `mv_refresh_state`: timestamp последнего refresh.
- `player_ranks`: materialized view. Положительный счёт ранжируется по убыванию суммы и по возрастанию `score_changed_at`. Нулевые счета делят одно последнее место и в топ не попадают.

Отдельная роль `mv_refresher` владеет materialized view и выполняет `REFRESH MATERIALIZED VIEW CONCURRENTLY` при старте, примерно через 2 секунды после изменения счёта и каждые 15 секунд как страховку. PostgreSQL advisory lock не даёт нескольким репликам обновлять одну MV одновременно.

## Запуск тестов

Тесты идут в том же Compose, против базы `scoring_test` и очереди с суффиксом `.test`. Они не делят данные и очередь с `app`.

```bash
docker compose --profile test run --rm test
```

Команда внутри образа: `npm test`, затем `npm run test:integration`. Сборка приложения проверяется на этапе `docker compose up --build`.

## Нагрузочное тестирование и планы запросов

Скрипт `scripts/benchmark-db.ts` наполняет `player_scores` заданным количеством записей (по умолчанию 100k), обновляет MV, выполняет baseline `COUNT(*)` vs MV top/rank и выводит p50/p99 вместе с `EXPLAIN (ANALYZE, BUFFERS)`. Он работает только с пустой БД и после прогона удаляет тестовые строки. Запускай его только на отдельной disposable benchmark DB и удали эту базу после прогона. Скрипт требует явный `BENCHMARK_ALLOW_RESET=true` и откажется работать, если в scoring-таблицах уже есть данные:

```bash
docker compose exec -e BENCHMARK_ALLOW_RESET=true -e BENCHMARK_PLAYERS=1000000 -e BENCHMARK_REPETITIONS=300 \
  -e DATABASE_URL=postgresql://scoring_app:scoring_app_dev@postgres:5432/scoring_bench \
  -e MV_REFRESH_DATABASE_URL=postgresql://mv_refresher:mv_refresher_dev@postgres:5432/scoring_bench \
  app npm run benchmark:db
```

Базу `scoring_bench` нужно создать пустой и удалить после прогона. Миграции на неё накатываются тем же `npm run migration:run` с этими URL.

k6 запускается отдельным контейнером, не сервисом основного Compose. Цель сценария — 5 000 запросов/сек:

```bash
docker run --rm --network betting_tournament_default -v "$PWD/perf:/scripts" grafana/k6 run \
  -e RATE=5000 -e DURATION=60s \
  -e BASE_URL=http://app:3000 \
  -e PLAYER_ID=9f9af7e9-46d3-4f90-bd4a-caf9d024f704 /scripts/leaderboard.js
```

Порог в сценарии — p99 < 20 мс. Это цель. На этой машине 5000 rps не удержались; фактические p50/p99, план запроса и hit ratio записаны в `DECISIONS.md`. На другом железе прогон нужно снять заново и записать как есть. Скрипт откажется работать, если база не пустая, и его нельзя направлять в рабочую `scoring`.

## Observability endpoints

| UI / endpoint | Local URL |
|---|---|
| NestJS API | http://localhost:3000 |
| Grafana (admin/admin) | http://localhost:3001 |
| Prometheus | http://localhost:9090 |
| Alertmanager | http://localhost:9093 |
| RabbitMQ Management (scoring/scoring_dev) | http://localhost:15672 |

Grafana, Prometheus и Alertmanager не входят в `docker compose up`. Их поднимает профиль `observability`. Provisioned dashboards: **Overview**, **Domain**, **Infrastructure**, **Alerts**. Prometheus rules — `observability/prometheus/alerts.yml`. Receiver Alertmanager — заглушка `127.0.0.1:9999` внутри контейнера, доставки нет. В реальном окружении её нужно заменить на Slack, Telegram или email relay. В реальном режиме я бы оставил этот стек включённым.

## Out of scope

Odds, матчи, расчёт исходов, betting engine, аутентификация, tournament UI, API Gateway, Kafka, sharding, outbox, Kubernetes и service mesh. Redis не является source of truth и не используется как замена MV.
