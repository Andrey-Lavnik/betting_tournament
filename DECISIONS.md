# DECISIONS — betting_tournament

Документ фиксирует вопросы, которые ТЗ не закрывает, и решения по ним. Числа производительности ниже сняты одним прогоном на этой машине и не переносятся на другое железо.

Локальный запуск и проверка — только Docker Compose: `docker compose up --build -d` для сервиса и `docker compose --profile test run --rm test` для unit- и интеграционных тестов. Node на хосте для приёмки не нужен.

## ADR-001. Граница сервиса — отдельный scoring bounded context

**Вопрос:** почему consumer-микросервис, а не монолит со ставками и турниром?

**Решение:** один deployable `betting_tournament`, одна ответственность: принимать факт рассчитанной ставки, превратить его в агрегированные очки и предоставить leaderboard. Betting Engine остаётся владельцем исхода ставки и `winAmount`; UI/tournament остаётся клиентом HTTP API.

**Почему:** scoring имеет отдельный поток событий, модель хранения, профиль нагрузки и контракт отказов. Объединение с Betting Engine связало бы жизненный цикл ставок и выдачу leaderboard. Внутренне дробить scoring на новые микросервисы не нужно: это один bounded context.

## ADR-002. Начислять по `winAmount`, не по `stake`

**Вопрос:** какая сумма становится очками?

**Решение:** Логичнее для продукта поступить так: считать выигранную сумму. `points_usd = round(winAmount × rate(currency), 4)`. `stake` обязателен во входном контракте и сохраняется в `bet_settlements.stake` (`NUMERIC(20,4)`), в формуле не участвует. Альтернатива `max(winAmount - stake, 0)` не используется: `stake` и `winAmount` уже разные величины, а `winAmount` назван суммой выигрыша.

**Почему:** вычитать `stake` имело бы смысл, если бы `winAmount` был полной выплатой вместе со ставкой, а очки должны были считаться только с чистой прибыли. В этом сервисе `winAmount` — уже сумма выигрыша. Считаем её через `decimal.js`, `ROUND_HALF_UP` до 4 знаков, как `NUMERIC(20,4)`. JSON-число принимается, десятичная строка тоже: строка не проходит через бинарный float до округления. Ставка лежит отдельной колонкой, а не jsonb: это одно число, его можно прочитать без разбора документа. Для старых строк и `pending_rollback` колонка nullable и заполняется, когда приходит settlement.

**Следствие:** `points` в API отдаются строкой с 4 знаками. Точного контракта ответа в ТЗ нет, а десятичную строку клиент форматирует сам, без двоичного float. Rollback списывает уже записанный `points_usd`, а не пересчитывает `winAmount` сегодняшним курсом.

## ADR-003. Курс валюты статичен в рамках запуска

**Решение:** `config/exchange-rates.yaml` содержит число USD за одну единицу валюты. Справочник загружается один раз при старте. `ExchangeRateService` отделён от handler и может быть заменён провайдером.

**Почему:** курс фиксируется на время жизни процесса. Отдельный источник исторических котировок в это задание не входит. Код валюты — от 3 до 10 заглавных букв, поэтому проходит и `USDT`: правила «ровно 3 буквы» у валют нет. Неизвестный код по-прежнему уходит в DLQ. `USDT: "1"` в `config/exchange-rates.yaml` — курс из конфига, не рыночная котировка. Остальные курсы в файле тоже заглушки.

**Следствие:** курс, по которому рассчитано событие, материализуется в `bet_settlements.points_usd`. Rollback использует сохранённую сумму и не зависит от того, какой курс сейчас лежит в конфиге. Новые начисления после restart используют новый конфиг; пересчёта истории нет.

**Contract error:** неизвестная валюта отправляется в DLQ как непроцессируемое событие, а не ретраится бесконечно.

## ADR-004. Inbox в PostgreSQL, не Redis key

**Вопрос:** в схеме ТЗ нет `eventId`. Чем гасить повторную доставку?

**Решение:** `processed_events(event_id PRIMARY KEY, ...)` — inbox в той же транзакции, что и изменение счёта. `eventId` идентифицирует одно сообщение, а не одну ставку: ставка — одно событие, откат — другое. Для `bet.settled` ключ — `eventId`, а если его нет, то `betId`. Для `bet.rollback` ключ всегда отдельный UUID v5: от `rollback-event:{eventId}`, либо от `rollback:{betId}`, если `eventId` нет. Один и тот же UUID в settlement и rollback больше не считается дублем и не проглатывает откат. Повтор того же отката остаётся no-op.

**Почему:** Redis не может атомарно зафиксировать дедупликацию вместе с PostgreSQL балансом. При падении между Redis `SET` и SQL commit можно потерять начисление или получить двойное начисление. Источник истины и защита at-least-once должны быть в одной транзакционной системе. Обязательный `eventId` отклонял бы буквальный payload ТЗ в DLQ.

**Порядок:** сначала transaction-scoped advisory lock по `betId`, затем inbox insert, затем state mutation. Advisory lock сериализует конкурирующие settled/rollback одного betId даже когда строки `bet_settlements` пока нет.

**Retention:** inbox очищается батчами от записей старше 30 дней. Это означает 30-дневное окно дедупликации: повторная публикация события старше окна требует отдельной процедуры reconciliation/replay, иначе она уже не защищена старой inbox-строкой.

## ADR-005. Rollback списывает зафиксированную USD-сумму

**Решение:** при обычном settled → rollback списывается `bet_settlements.points_usd`, записанный при settlement. Значения `currency`, `stake`, `winAmount` из rollback payload не используются. Дополнительные поля rollback допускаются контрактом (`passthrough`), но handler читает только `eventId`, `betId`, `playerId`, `reason`.

**Почему:** изменение курса не должно изменять размер возврата. Rollback отменяет конкретное ранее совершённое начисление, а не повторно считает бизнес-результат.

**Domain invariants:** `playerId` rollback должен совпадать с playerId settlement; иначе событие не проходит обработку. Списание с условием `total_usd >= points_usd` и DB CHECK `total_usd >= 0` защищают от ухода баланса в минус. Нарушение считается непроцессируемым событием и идёт в DLQ.

## ADR-006. Out-of-order rollback — pending state, не DLQ

**Решение:** rollback без settlement создаёт `bet_settlements.status='pending_rollback'`. Когда позже придёт settled, сумма и settlement metadata фиксируются, статус сразу становится `rolled_back`, `player_scores` не увеличивается.

**Почему:** для продукта это нормальный порядок событий движка ставок, а не битое сообщение одного микросервиса. Out-of-order — допустимое свойство доставки. DLQ заставила бы вручную переигрывать корректный бизнес-поток.

**Reconciliation:** cron пересчитывает возраст старейшего pending rollback, экспортирует `pending_rollback_oldest_seconds` и пишет warn после 5 минут. Alert thresholds: warning >300s, critical >900s.

**Concurrency:** advisory lock по `betId` определяет безопасный сериализованный порядок изменений; транзакция атомарно фиксирует inbox и state machine.

## ADR-007. Re-settlement находится вне скоупа

**Решение:** после `settled` или `rolled_back` новый `bet.settled` с новым `eventId`, но тем же `betId`, отвергается и попадает в DLQ. В логе и в `dlq_messages_total` причина — `resettlement`, чтобы сообщение не выглядело как обычная ошибка схемы. Отдельный спор в это ТЗ не входит: в реальной системе это новое событие движка, а не второй settlement того же `betId`.

**Почему:** повторный расчёт ставки меняет семантику ключа идемпотентности и требует правил компенсации предыдущей версии. ТЗ такой пересчёт не задаёт, поэтому отдельный поток диспута сюда не добавлялся.

## ADR-008. Leaderboard: COUNT baseline → MV → MV + Redis

**Решение:** production read path использует `player_ranks` materialized view. Топ-100 — это игроки с `total_usd > 0`, по `rank`. Позиция игрока ищется по уникальному индексу `player_id`. Положительные счета упорядочены по `total_usd DESC`, затем `score_changed_at ASC`, затем `player_id`. Нулевые счета в топ не входят. В `me` все они получают одно место: число игроков с положительным счётом плюс 1. В качестве baseline сохранён прямой запрос по `player_scores` + `COUNT(*)` для позиции игрока в `scripts/benchmark-db.ts`.

**Почему:** `COUNT(*) WHERE score is ahead` должен прочитать все подходящие index entries, то есть стоимость зависит от числа игроков выше пользователя; в худшем случае это O(N). Lookup rank по `player_id` в MV — индексный lookup O(log N), top-100 — индексный scan с ограничением 100 строк.

**Redis cache:** в multi-instance deployment 3–5 реплик локальные LRU-кэши не разделяют результаты. Shared L2 уменьшает повторные обращения к MV между репликами. Redis не рассчитывает ranks и не является source of truth.

### Числа производительности

Прогон 1 декабря 2026. Хост: AMD Ryzen 9 6900HX, 16 ГБ RAM. Docker отдал контейнерам 16 CPU и 7.36 ГБ RAM. PostgreSQL 17.12, образ `postgres:17-alpine`. Запросы benchmark шли пулом из 4 соединений внутри контейнера `app`. База `scoring_bench` была пустой, после прогона удалена. В рабочей `scoring` на время k6 было 4 игрока: HTTP-цифры ниже — это путь приложения, не запрос по миллиону строк.

| Read path | Top-100 p50/p99 | Rank p50/p99 | Cache hit ratio | Статус |
|---|---:|---:|---:|---|
| Baseline: `player_scores` + COUNT | 0.517 мс / 1.760 мс | 99.333 мс / 120.337 мс | n/a | 1 000 000 игроков, 300 повторов |
| `player_ranks` MV | 0.608 мс / 1.082 мс | 0.398 мс / 1.373 мс | n/a | Index Only Scan, heap fetches 0 |
| HTTP, L1, Redis выключен | ответ целиком, см. k6 | в том же ответе | L1 asof 0.9945, top100 0.9914, rank 0.9914 | 400 rps держит p99 < 20 мс; 5000 rps нет |

`EXPLAIN (ANALYZE, BUFFERS)` топ-100 на 1 000 000 строк: baseline — `Index Only Scan` по `idx_scores_leaderboard`, execution 0.086 мс, shared hit 4. View — `Index Only Scan` по `player_ranks_top_idx`, execution 0.056 мс, shared hit 4. Длительность самого `REFRESH` на миллионе отдельной цифрой не снималась.

k6 шёл отдельным контейнером `grafana/k6` в сети Compose, Redis был выключен:

- 5000 rps, 60 с, до 5000 VU: завершено 1772 запр/с, отброшено 145 805 итераций, 10.50% ответов не 200, медиана 96.75 мс, p99 29.22 с.
- 400 rps, 30 с, до 40 VU: 400 запр/с, ошибок нет, медиана 0.740 мс, p99 5.57 мс.
- 2000 rps, 30 с, потолок 250 VU: завершено 1978 запр/с, 670 итераций отброшено, ошибок нет, медиана 5.14 мс, p99 208.73 мс.

Hit ratio снят с `/metrics` после прогонов 400 и 2000 на свежем процессе. L2 не использовался. Повторить замер можно на новой пустой базе, не на рабочей `scoring`; после прогона базу нужно удалить. Если машина не держит 5000 rps, в документ пишется фактически достигнутый режим.

```bash
docker compose exec -e BENCHMARK_ALLOW_RESET=true -e BENCHMARK_PLAYERS=1000000 -e BENCHMARK_REPETITIONS=300 \
  -e DATABASE_URL=postgresql://scoring_app:scoring_app_dev@postgres:5432/scoring_bench \
  -e MV_REFRESH_DATABASE_URL=postgresql://mv_refresher:mv_refresher_dev@postgres:5432/scoring_bench \
  app npm run benchmark:db
```

При повторе сохрани CPU/RAM, версию PostgreSQL, pool size, объём данных, p50/p99, `EXPLAIN (ANALYZE, BUFFERS)` и cache hit rate. Подставленные числа в таблицу не писать.

## ADR-009. Materialized view — компромисс между read latency и refresh cost

**Решение:** `player_ranks` обновляется `REFRESH MATERIALIZED VIEW CONCURRENTLY` отдельной ролью `mv_refresher`. После commit начисления или отката ставится один отложенный refresh примерно через 2 секунды: пачка событий схлопывается в один refresh, и он не выполняется внутри транзакции ставки. Крон раз в 15 секунд остаётся страховкой, первый refresh идёт при старте. `mv_refresh_state` хранит время последнего успешного refresh, API отдаёт его в `asOf`. Кэш на каждое событие не сбрасывается.

**Почему:** leaderboard — read-heavy endpoint, а агрегат игроков меняется потоком событий. MV переносит сортировку и расчёт rank из каждого HTTP запроса в фоновое обновление. Короткий TTL и более частый refresh держат один снимок `asOf`.

**Цена:** refresh должен перечитать актуальный scoring dataset и пересобрать MV; фактическое время и IO — предмет измерения на 1M. Ожидаемая задержка лидерборда — около 2–4 секунд: отложенный refresh плюс TTL кэша 2 секунды. Крон в 15 секунд страхует пропущенный refresh, а не задаёт обычную задержку.

**Multi-instance:** один PostgreSQL session advisory lock допускает только один refresh одновременно. При недоступности refresh age растёт и активируется alert; старый MV продолжает читаться, пока доступен PG.

**Триггер:** при 10M+ игроков измерить refresh duration, WAL/IO и MV lag. Если refresh перестаёт укладываться в бюджет, рассмотреть Redis ZSET как отдельную primary read model только вместе с outbox/rebuild pipeline. В рамках текущего задания этого нет.

## ADR-010. PostgreSQL schema, индексы, autovacuum и retention

**Решение:** `player_scores.total_usd` — `NUMERIC(20,4)` с CHECK non-negative. `score_changed_at` — момент, когда текущая сумма стала такой; обновляется только если сумма реально изменилась. Индекс лидерборда — `(total_usd DESC, score_changed_at ASC, player_id ASC)`. fillfactor 70; autovacuum thresholds подобраны агрессивнее дефолтных. `bet_settlements` имеет primary key `bet_id`, nullable `stake NUMERIC(20,4)`, индекс по игроку и partial index для `pending_rollback`. Отдельный unique index `bet_id WHERE status = 'settled'` не создаётся: первичный ключ уже запрещает вторую строку той же ставки. `processed_events` индексируется по `processed_at` для retention.

**Почему:** агрегат часто обновляется; меньший fillfactor оставляет место для HOT/update churn, autovacuum thresholds выбраны более агрессивными, чем defaults. Leaderboard top-100 может использовать индекс без полного heap fetch при подходящем visibility map.

**Проверка:** `EXPLAIN (ANALYZE, BUFFERS)` обязателен; `Index Only Scan` зависит от visibility map/vacuum и не гарантируется одним только INCLUDE-индексом. После seed/нагрузки нужно `ANALYZE`/проверить план.

## ADR-011. RabbitMQ quorum queue и publisher confirms

**Решение:** topic exchange `bets`; queue `scoring.bets.settled` — quorum, `x-max-length=1_000_000`, `x-overflow=reject-publish`, `x-delivery-limit=3`; consumer `prefetch=20`, manual ack. Publisher использует persistent messages и confirm channel. DLX `bets.dlx` направляет в `scoring.bets.dlq`.

**Почему:** quorum queue даёт replicated queue semantics; delivery limit ограничивает poison retries; reject-publish обеспечивает backpressure вместо бесконтрольного удаления oldest/newest; prefetch=20 ограничивает unacked сообщения на consumer и не позволяет одному процессу неограниченно буферизовать доставку. Publisher confirm не считает сообщение опубликованным до broker confirmation.

**DLQ без TTL:** очередь `scoring.bets.dlq` не получает `x-message-ttl`. Короткий TTL стирал бы poison-сообщение через минуту, раньше разбора. Сообщение лежит, пока его не заберут вручную. Метрика `dlq_messages_total` растёт только на `nack(requeue=false)`: и contract error, и исчерпание попыток отвергаются без requeue. Повторный `nack(requeue=true)` в метрику DLQ не пишется.

**Backpressure:** при длине очереди 1M publish отклоняется; debug producer получит `503`, внешний publisher должен повторить с backoff.

## ADR-012. Redis как shared L2, а не источник истины

**Решение:** L1 LRU в каждом процессе; L2 Redis общий для реплик, когда он включён. В обычном Compose `REDIS_ENABLED=false`, а сервис Redis лежит в профиле `cache`: для локальной сдачи L2 не обязателен, в реальном режиме с несколькими репликами я бы его включил. Выключенный конфигом Redis не считается аварией. Сначала кэшируется `lb:asof` (TTL 2 с) — время последнего refresh. Топ и позиция хранятся отдельно, но ключ включает это значение: `lb:top100:{asOf}` и `lb:rank:{asOf}:{playerId}`, у обоих TTL 2 с. Если игрок уже есть в топ-100, в `me` подставляется та же строка. Read sequence: L1 → L2 → MV. Settlement и rollback кэш не сбрасывают.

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

**Решение:** Prometheus `/metrics`, структурные pino JSON logs, OpenTelemetry SDK без экспортёра, пока в окружении не задан `OTEL_TRACES_EXPORTER`, `OTEL_LOGS_EXPORTER` или `OTEL_METRICS_EXPORTER`. Grafana, Prometheus и Alertmanager остаются в репозитории: в реальном режиме я бы их использовал. Обычный `docker compose up` их не поднимает, для этого есть профиль `observability`. Webhook Alertmanager — явная заглушка: доставки нет, отдельный приёмник в основной стек не добавляется. Счётчик `dlq_messages_total` при старте инициализируется нулём по меткам `contract`, `resettlement` и `retry_exhausted`, чтобы первая пачка сообщений была видна как прирост, а не как новая серия.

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

SLO — целевые operational budgets, а не утверждение, что репозиторий уже их достигает. Alertmanager в профиле `observability` шлёт на `127.0.0.1:9999` внутри своего контейнера; этот адрес никто не слушает, так что алерт не доставляется. Рабочий receiver настраивается при настоящем deployment.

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
| Redis выключен конфигом | L1 и MV; `degraded=false`; в `/health/ready` зависимость `redis` равна `"disabled"` |
| Redis включён и недоступен | circuit breaker открывается; L1/MV fallback, `degraded=true`, readiness остаётся 200 при доступных PG/RMQ |
| MV refresh lag | API продолжает отдавать последнее materialized view; `asOf` показывает реальную свежесть; alert по age |
| PostgreSQL down | readiness 503. Уже кэшированные ответы могут кратко обслуживаться до TTL; после cache miss read path возвращает 503. Consumer не ACK'ает незафиксированные изменения и retry'ит |
| RabbitMQ down | readiness 503, HTTP leaderboard остаётся доступен, сообщения остаются у publisher/broker; consumer reconnect с exponential backoff; при shutdown consumer cancel → drain in-flight → close |
| App SIGTERM | прекращаем новые deliveries, ждём in-flight handlers, затем закрываем каналы/соединение; незавершённое сообщение остаётся unacked и будет доставлено повторно |

## Дополнительные оговорки к реализации

- `betId` и `playerId` остаются UUID. Это моё решение: один контракт идентификаторов, продюсер присылает UUID. Другой формат уходит в DLQ, а не-UUID в `X-Player-Id` даёт 400.
- `X-Player-Id` необязателен. Без него ответ содержит топ и `me: null`.
- `settledAt` без таймзоны читается как UTC. Если смещение передано, оно сохраняется как есть.
- Порядок лидерборда для положительного счёта: `total_usd DESC`, `score_changed_at ASC`, `player_id ASC`. При равенстве очков выше тот, кто раньше пришёл к текущей сумме. `player_id` остаётся последним тай-брейком, если даты совпали, поэтому одинаковых rank у живых счетов нет.
- Игрок с нулём остаётся в `player_scores`. В топ-100 он не входит. В `me` все нули делят одно последнее место.
- Контракт `bet.rollback`: читаются `eventId?`, `betId`, `playerId`, `reason?`. Денежные поля отката не читаются. Лишние поля пропускаются. Чужой `playerId` уходит в DLQ: откат — факт движка о конкретной ставке, а не действие другого игрока.
- Inbox хранится 30 дней.
- Debug controller проверяет `NODE_ENV` на каждом запросе и возвращает 404 в production; для настоящего deployment debug module разумно исключить на этапе сборки. Compose создаёт отдельного RabbitMQ пользователя `scoring`: встроенный `guest` обычно ограничен loopback и не подходит для межконтейнерного подключения.
- Интеграционные тесты не поднимают собственные контейнеры. `docker compose --profile test run --rm test` гоняет их против Postgres и RabbitMQ из Compose: база `scoring_test`, очередь `scoring.bets.settled.test`. После прогона тест удаляет эту очередь и её DLQ, чтобы они не оставались привязанными к exchange `bets`. Сценарии: повтор `eventId`, общий `eventId` у settlement и rollback, payload без `eventId`, rollback раньше settlement, EUR и USDT, время без таймзоны, чужой `playerId`, повторный settlement того же `betId` с причиной `resettlement`, rollback в минус, битый JSON в DLQ без TTL, ноль вне топа, равные счета по дате достижения, топ-100 и позиция игрока после `REFRESH` при выключенном Redis.
