# DECISIONS — betting_tournament

Документ фиксирует вопросы, которые ТЗ не закрывает, и решения по ним. Числа производительности ниже не подменяют benchmark: пока прогона нет, в таблице стоит «не измерено».

Локальный запуск и проверка — только Docker Compose: `docker compose up --build -d` для сервиса и `docker compose --profile test run --rm test` для unit- и интеграционных тестов. Node на хосте для приёмки не нужен.

## ADR-001. Граница сервиса — отдельный scoring bounded context

**Вопрос:** почему consumer-микросервис, а не монолит со ставками и турниром?

**Решение:** один deployable `betting_tournament`, одна ответственность: принимать факт рассчитанной ставки, превратить его в агрегированные очки и предоставить leaderboard. Betting Engine остаётся владельцем исхода ставки и `winAmount`; UI/tournament остаётся клиентом HTTP API.

**Почему:** scoring имеет отдельный поток событий, модель хранения, профиль нагрузки и контракт отказов. Объединение с Betting Engine связало бы жизненный цикл ставок и выдачу leaderboard. Внутренне дробить scoring на новые микросервисы не нужно: это один bounded context.

## ADR-002. Начислять по `winAmount`, не по `stake`

**Вопрос:** какая сумма становится очками?

**Решение:** `points_usd = round(winAmount × rate(currency), 4)`. `stake` обязателен во входном контракте и остаётся аудитом сообщения, в формуле не участвует. Альтернатива `max(winAmount - stake, 0)` не используется: ТЗ называет единицей начисления выигранную сумму, а поле для неё — `winAmount`.

**Почему:** вычитать `stake` имело бы смысл, если бы `winAmount` был полной выплатой вместе со ставкой, а очки должны были считаться только с чистой прибыли. В этом сервисе `winAmount` — уже сумма выигрыша. Считаем её через `decimal.js`, `ROUND_HALF_UP` до 4 знаков, как `NUMERIC(20,4)`. JSON-число принимается, десятичная строка тоже: строка не проходит через бинарный float до округления.

**Следствие:** `points` в API отдаются строкой. Rollback списывает уже записанный `points_usd`, а не пересчитывает `winAmount` сегодняшним курсом.

## ADR-003. Курс валюты статичен в рамках запуска

**Решение:** `config/exchange-rates.yaml` содержит число USD за одну единицу валюты. Справочник загружается один раз при старте. `ExchangeRateService` отделён от handler и может быть заменён провайдером.

**Почему:** курс фиксируется на время жизни процесса. Отдельный источник исторических котировок в это задание не входит.

**Следствие:** курс, по которому рассчитано событие, материализуется в `bet_settlements.points_usd`. Rollback использует сохранённую сумму и не зависит от того, какой курс сейчас лежит в конфиге. Новые начисления после restart используют новый конфиг; пересчёта истории нет.

**Contract error:** неизвестная валюта отправляется в DLQ как непроцессируемое событие, а не ретраится бесконечно.

## ADR-004. Inbox в PostgreSQL, не Redis key

**Вопрос:** в схеме ТЗ нет `eventId`. Чем гасить повторную доставку?

**Решение:** `processed_events(event_id PRIMARY KEY, ...)` — inbox в той же транзакции, что и изменение счёта. Если продюсер прислал `eventId`, ключ — он. Если нет, для `bet.settled` ключ — `betId`, для `bet.rollback` — UUID v5 от `rollback:{betId}`. Второй ключ намеренно другой: settlement и rollback одной ставки оба должны записаться в inbox. Повтор того же ключа — no-op.

**Почему:** Redis не может атомарно зафиксировать дедупликацию вместе с PostgreSQL балансом. При падении между Redis `SET` и SQL commit можно потерять начисление или получить двойное начисление. Источник истины и защита at-least-once должны быть в одной транзакционной системе. Обязательный `eventId` отклонял бы буквальный payload ТЗ в DLQ.

**Порядок:** сначала transaction-scoped advisory lock по `betId`, затем inbox insert, затем state mutation. Advisory lock сериализует конкурирующие settled/rollback одного betId даже когда строки `bet_settlements` пока нет.

**Retention:** inbox очищается батчами от записей старше 30 дней. Это означает 30-дневное окно дедупликации: повторная публикация события старше окна требует отдельной процедуры reconciliation/replay, иначе она уже не защищена старой inbox-строкой.

## ADR-005. Rollback списывает зафиксированную USD-сумму

**Решение:** при обычном settled → rollback списывается `bet_settlements.points_usd`, записанный при settlement. Значения `currency`, `stake`, `winAmount` из rollback payload не используются. Дополнительные поля rollback допускаются контрактом (`passthrough`), но handler читает только `eventId`, `betId`, `playerId`, `reason`.

**Почему:** изменение курса не должно изменять размер возврата. Rollback отменяет конкретное ранее совершённое начисление, а не повторно считает бизнес-результат.

**Domain invariants:** `playerId` rollback должен совпадать с playerId settlement; иначе событие не проходит обработку. Списание с условием `total_usd >= points_usd` и DB CHECK `total_usd >= 0` защищают от ухода баланса в минус. Нарушение считается непроцессируемым событием и идёт в DLQ.

## ADR-006. Out-of-order rollback — pending state, не DLQ

**Решение:** rollback без settlement создаёт `bet_settlements.status='pending_rollback'`. Когда позже придёт settled, сумма и settlement metadata фиксируются, статус сразу становится `rolled_back`, `player_scores` не увеличивается.

**Почему:** out-of-order — допустимое свойство доставки, а не ошибка контракта. DLQ заставила бы вручную переигрывать корректный бизнес-поток.

**Reconciliation:** cron пересчитывает возраст старейшего pending rollback, экспортирует `pending_rollback_oldest_seconds` и пишет warn после 5 минут. Alert thresholds: warning >300s, critical >900s.

**Concurrency:** advisory lock по `betId` определяет безопасный сериализованный порядок изменений; транзакция атомарно фиксирует inbox и state machine.

## ADR-007. Re-settlement находится вне скоупа

**Решение:** после `settled` или `rolled_back` новый `bet.settled` с новым `eventId`, но тем же `betId`, отвергается как unsupported re-settlement и попадает в DLQ. Новый экономический расчёт в реальной системе должен иметь новый `betId` или отдельную версионированную модель revision.

**Почему:** повторный расчёт ставки меняет семантику ключа идемпотентности и требует правил компенсации предыдущей версии. ТЗ прямо исключает re-settlement.

## ADR-008. Leaderboard: COUNT baseline → MV → MV + Redis

**Решение:** production read path использует `player_ranks` materialized view. Top-100 читается по `rank`; позиция игрока ищется по уникальному индексу `player_id`. В качестве baseline сохранён прямой запрос по `player_scores` + `COUNT(*)` для позиции игрока в `scripts/benchmark-db.ts`.

**Почему:** `COUNT(*) WHERE score is ahead` должен прочитать все подходящие index entries, то есть стоимость зависит от числа игроков выше пользователя; в худшем случае это O(N). Lookup rank по `player_id` в MV — индексный lookup O(log N), top-100 — индексный scan с ограничением 100 строк.

**Redis cache:** в multi-instance deployment 3–5 реплик локальные LRU-кэши не разделяют результаты. Shared L2 уменьшает повторные обращения к MV между репликами. Redis не рассчитывает ranks и не является source of truth.

### Числа производительности

| Read path | Top-100 p50/p99 | Rank p50/p99 | Cache hit ratio | Статус |
|---|---:|---:|---:|---|
| Baseline: `player_scores` + COUNT | не измерено | не измерено | n/a | benchmark script готов |
| `player_ranks` MV | не измерено | не измерено | n/a | runtime DoD не подтверждён |
| MV + LRU/Redis | не измерено | не измерено | не измерено | k6/Prometheus прогон не выполнен |

Не заполняю таблицу оценочными или выдуманными числами. Для получения данных:

```bash
docker compose exec -e BENCHMARK_ALLOW_RESET=true -e BENCHMARK_PLAYERS=1000000 -e BENCHMARK_REPETITIONS=300 app npm run benchmark:db
k6 run -e RATE=5000 -e DURATION=60s -e BASE_URL=http://localhost:3000 \
  -e PLAYER_ID=<seeded-player-uuid> perf/leaderboard.js
```

Нужно сохранить CPU/RAM, версию PostgreSQL, pool size, объём данных, p50/p99, `EXPLAIN (ANALYZE, BUFFERS)` и `redis_cache_hit_ratio` из Prometheus.

## ADR-009. Materialized view — компромисс между read latency и refresh cost

**Решение:** `player_ranks` обновляется `REFRESH MATERIALIZED VIEW CONCURRENTLY` при старте процесса и далее каждые 15 секунд отдельной ролью `mv_refresher`. `mv_refresh_state` хранит время последнего успешного refresh, API отдаёт его в `asOf`.

**Почему:** leaderboard — read-heavy endpoint, а агрегат игроков меняется потоком событий. MV переносит сортировку/rank calculation из каждого HTTP запроса в фоновое обновление.

**Цена:** refresh должен перечитать актуальный scoring dataset и пересобрать MV; фактическое время/IO — обязательный предмет измерения на 1M. Период 15s означает возможное отставание leaderboard до интервала refresh плюс время обновления и cache TTL.

**Multi-instance:** один PostgreSQL session advisory lock допускает только один refresh одновременно. При недоступности refresh age растёт и активируется alert; старый MV продолжает читаться, пока доступен PG.

**Триггер:** при 10M+ игроков измерить refresh duration, WAL/IO и MV lag. Если refresh перестаёт укладываться в бюджет, рассмотреть Redis ZSET как отдельную primary read model только вместе с outbox/rebuild pipeline. В рамках текущего задания этого нет.

## ADR-010. PostgreSQL schema, индексы, autovacuum и retention

**Решение:** `player_scores.total_usd` — `NUMERIC(20,4)` с CHECK non-negative; covering index `(total_usd DESC, player_id ASC) INCLUDE (updated_at)`; fillfactor 70; autovacuum thresholds подобраны агрессивнее дефолтных. `bet_settlements` имеет primary key `bet_id`, индекс по игроку и partial index для `pending_rollback`. Отдельный unique index `bet_id WHERE status = 'settled'` не создаётся: первичный ключ уже запрещает вторую строку той же ставки. `processed_events` индексируется по `processed_at` для retention.

**Почему:** агрегат часто обновляется; меньший fillfactor оставляет место для HOT/update churn, autovacuum thresholds выбраны более агрессивными, чем defaults. Leaderboard top-100 может использовать индекс без полного heap fetch при подходящем visibility map.

**Проверка:** `EXPLAIN (ANALYZE, BUFFERS)` обязателен; `Index Only Scan` зависит от visibility map/vacuum и не гарантируется одним только INCLUDE-индексом. После seed/нагрузки нужно `ANALYZE`/проверить план.

## ADR-011. RabbitMQ quorum queue и publisher confirms

**Решение:** topic exchange `bets`; queue `scoring.bets.settled` — quorum, `x-max-length=1_000_000`, `x-overflow=reject-publish`, `x-delivery-limit=3`; consumer `prefetch=20`, manual ack. Publisher использует persistent messages и confirm channel. DLX `bets.dlx` направляет в `scoring.bets.dlq`.

**Почему:** quorum queue даёт replicated queue semantics; delivery limit ограничивает poison retries; reject-publish обеспечивает backpressure вместо бесконтрольного удаления oldest/newest; prefetch=20 ограничивает unacked сообщения на consumer и не позволяет одному процессу неограниченно буферизовать доставку. Publisher confirm не считает сообщение опубликованным до broker confirmation.

**DLQ без TTL:** очередь `scoring.bets.dlq` не получает `x-message-ttl`. Короткий TTL стирал бы poison-сообщение через минуту, раньше разбора. Сообщение лежит, пока его не заберут вручную. Метрика `dlq_messages_total` растёт только на `nack(requeue=false)`: и contract error, и исчерпание попыток отвергаются без requeue. Повторный `nack(requeue=true)` в метрику DLQ не пишется.

**Backpressure:** при длине очереди 1M publish отклоняется; debug producer получит `503`, внешний publisher должен повторить с backoff.

## ADR-012. Redis как shared L2, а не источник истины

**Решение:** L1 LRU в каждом процессе; L2 Redis общий для реплик. Сначала кэшируется `lb:asof` (TTL 2 с) — время последнего refresh. Топ и позиция хранятся отдельно, но ключ включает это значение: `lb:top100:{asOf}` и `lb:rank:{asOf}:{playerId}`, у обоих TTL 2 с. Если игрок уже есть в топ-100, в `me` подставляется та же строка. Read sequence: L1 → L2 → MV. Settlement и rollback кэш не сбрасывают.

**Почему:** разный срок жизни топа и позиции давал в одном ответе два разных снимка. Общий `asOf` в ключе держит их на одном поколении view. Redis — общий L2 между репликами, чтобы они не ходили в MV на каждом промахе своего LRU. Для одного горячего ключа топа локальный LRU и так держит почти все повторы; выигрыш L2 — общие ключи между процессами. Пока нет замера из Compose, этот выигрыш не объявляется достигнутым. Точность чтения задают TTL и `asOf`, не инвалидация на каждую ставку.

**Circuit breaker:** 5 ошибок открывают Redis breaker на 30s; затем допускается один half-open probe. Redis open/down → L1 (если есть) → MV; запрос не падает только из-за cache failure. Метрики `redis_available`, `redis_command_duration_seconds`, `redis_cache_hit_ratio`, `service_degraded{component="redis"}`.

**Когда Redis не нужен:** single-instance deployment или нагрузка, при которой MV выдерживает весь read QPS с нужным p99. Триггер отключения — measured cache benefit близок к нулю и стоимость/сложность Redis выше экономии.

**Когда нужен следующий уровень:** при 10M+ игроков измерить refresh/read. Redis ZSET не включается автоматически: нужен отдельный проект, outbox и rebuild из PostgreSQL.

## ADR-013. Error taxonomy и retry/DLQ

| Класс | Пример | Действие | Причина |
|---|---|---|---|
| Contract | invalid JSON, Zod parse, unknown currency, playerId mismatch | `nack(requeue=false)` → DLQ | повтор не исправит сообщение |
| Transient infra | PG reset/deadlock, Rabbit channel interruption | `nack(requeue=true)` | повтор может пройти после восстановления |
| Poison | transient failure после delivery limit | `nack(requeue=false)` → DLQ, critical metric/log | автоматические попытки исчерпаны |
| Domain anomaly | rollback пришёл до settled | persist `pending_rollback`, ack | это ожидаемый порядок событий, не bad message |
| Application bug | TypeError/unexpected failure | retry под delivery limit → DLQ | не терять сообщение молча; alert/issue required |

Redis failure не попадает в consumer error path: cache деградирует к MV. Ошибка чтения PostgreSQL отражается `503` на leaderboard; запись consumer retry'ится.

## ADR-014. Observability, SLO и alerting

**Решение:** Prometheus `/metrics`, структурные pino JSON logs, OpenTelemetry SDK без экспортёра, пока в окружении не задан `OTEL_TRACES_EXPORTER`, `OTEL_LOGS_EXPORTER` или `OTEL_METRICS_EXPORTER`. Grafana dashboards лежат в репозитории, Alertmanager в Compose смотрит на локальный webhook-placeholder.

**RED metrics:** HTTP request counter, duration histogram, inflight gauge. Consumer metrics: processed by event/status, duration, inflight, queue ready/unacked. Domain: points added/rolled back, settlement states, oldest pending rollback. Data/infra: DB pool, transaction time, MV age/refresh, Redis availability/command time/cache ratio, Node runtime defaults.

| SLI | SLO / target | Alert |
|---|---|---|
| Leaderboard p99 | <20ms target | >50ms/5m warning; >200ms/2m critical |
| Settled handler p99 | <50ms target | >100ms/5m warning |
| Consumer ready lag | <5k | >5k/60s warning; >20k/30s critical |
| Oldest pending rollback | <300s | >300s warning; >900s critical |
| DLQ | 0 | any for 5m warning; >10/min critical |
| MV refresh age | <30s (one refresh interval plus margin) | >60s warning; >180s critical |
| Redis availability | 1 | down 30s warning; 5m critical |
| DB pool waiting | 0 | >5 for 2m warning |

SLO — целевые operational budgets, а не утверждение, что репозиторий уже их достигает. В compose Alertmanager отправляет на localhost webhook placeholder; рабочий receiver нужно настроить при deployment.

## ADR-015. Масштабирование — только по измеряемым триггерам

| Нагрузка / размер | Следующий уровень | Причина |
|---|---|---|
| До ~1M игроков, до 2k settlements/s, до 5k leaderboard QPS (design target) | один PostgreSQL primary, MV, Redis L2, 3–5 Nest replicas | сначала измерить индекс/refresh/cache; не добавлять распределённые системы заранее |
| 10M+ игроков | оценить Redis ZSET primary read model + outbox/rebuild | refresh full MV может стать дорогим; нужен надёжный поток обновлений |
| >5k settlements/s | batch score updates + outbox | per-event transaction/update начинает быть bottleneck; batch снижает write amplification |
| >50k settlements/s | partition `processed_events`, выделенный writer | inbox insert contention/retention и горячий aggregate writer требуют отдельной архитектуры |

Все цифры — пороги, после которых архитектуру стоит пересматривать. Это не результаты benchmark данного кода.

## ADR-016. Graceful degradation

| Зависимость | Поведение |
|---|---|
| Redis down | Redis circuit breaker открывается; L1/MV fallback, `degraded=true`, readiness остаётся 200 при доступных PG/RMQ |
| MV refresh lag | API продолжает отдавать последнее materialized view; `asOf` показывает реальную свежесть; alert по age |
| PostgreSQL down | readiness 503. Уже кэшированные ответы могут кратко обслуживаться до TTL; после cache miss read path возвращает 503. Consumer не ACK'ает незафиксированные изменения и retry'ит |
| RabbitMQ down | readiness 503, HTTP leaderboard остаётся доступен, сообщения остаются у publisher/broker; consumer reconnect с exponential backoff; при shutdown consumer cancel → drain in-flight → close |
| App SIGTERM | прекращаем новые deliveries, ждём in-flight handlers, затем закрываем каналы/соединение; незавершённое сообщение остаётся unacked и будет доставлено повторно |

## Дополнительные оговорки к реализации

- `player_id` принят как UUID, потому что так задана DDL. Внешний producer должен присылать UUID.
- `player_ranks` использует `RANK() OVER (ORDER BY total_usd DESC, player_id ASC)`. UUID tie-break делает порядок детерминированным; одинаковых rank values не будет.
- `player_scores` оставляет игрока с нулевым total после полного rollback. Это сохраняет агрегатную строку; такой игрок может присутствовать в MV в нижней части leaderboard. Удаление zero-score игроков не включено в DDL/контракт.
- `stake` в `bet_settlements` не хранится: поле принимается и валидируется, но в начислении не участвует.
- Debug controller проверяет `NODE_ENV` на каждом запросе и возвращает 404 в production; для настоящего deployment debug module разумно исключить на этапе сборки. Compose создаёт отдельного RabbitMQ пользователя `scoring`: встроенный `guest` обычно ограничен loopback и не подходит для межконтейнерного подключения.
- Интеграционные тесты не поднимают собственные контейнеры. `docker compose --profile test run --rm test` гоняет их против Postgres, RabbitMQ и Redis из Compose: база `scoring_test`, очередь `scoring.bets.settled.test`. Так тест не забирает сообщения у `app` и не требует Docker-in-Docker. Сценарии: повтор `eventId`, payload без `eventId`, rollback раньше settlement, EUR по `config/exchange-rates.yaml`, чужой `playerId`, повторный settlement того же `betId`, rollback в минус, битый JSON в DLQ без TTL, топ-100 и позиция игрока после `REFRESH` при выключенном Redis-клиенте.
