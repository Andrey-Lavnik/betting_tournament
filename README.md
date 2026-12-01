# betting_tournament

Скоринг и лидерборд. Запуск — Docker Compose: PostgreSQL, RabbitMQ и приложение. Node на хосте не нужен.

## Запуск

Нужен Docker Compose v2 и доступ в registry, чтобы скачать образы.

```bash
docker compose up --build -d
```

Первый запуск собирает образ и применяет миграции при старте контейнера. Это может занять несколько минут.

| Сервис | Адрес |
|---|---|
| Приложение | http://localhost:3000 |
| RabbitMQ Management | http://localhost:15672 (`scoring` / `scoring_dev`) |
| PostgreSQL | `localhost:5432` |

Проверка, что процесс поднялся:

```bash
curl http://localhost:3000/health/live
curl http://localhost:3000/health/ready
```

`/health/ready` отвечает `200`, когда доступны PostgreSQL и RabbitMQ.

В PowerShell у `curl` другое значение. Вызывайте `curl.exe` с теми же аргументами.

## Проверка начисления

Отправить расчёт одной ставки:

```bash
curl -X POST http://localhost:3000/debug/publish \
  -H "content-type: application/json" \
  -d "{\"routingKey\":\"bet.settled\",\"payload\":{\"eventId\":\"4bf9e3f0-2899-4c0c-9fb0-0445674f6c6d\",\"betId\":\"c5b62a94-6e8d-4c87-9575-97332230dd7a\",\"playerId\":\"9f9af7e9-46d3-4f90-bd4a-caf9d024f704\",\"currency\":\"USD\",\"stake\":10,\"winAmount\":25.5,\"settledAt\":\"2026-01-01T10:00:00.000Z\"}}"
```

Подождать около 4 секунд и открыть лидерборд:

```bash
curl http://localhost:3000/leaderboard \
  -H "X-Player-Id: 9f9af7e9-46d3-4f90-bd4a-caf9d024f704"
```

В `me.points` будет `25.5000`.

## Остановка

```bash
docker compose down
```

Данные PostgreSQL остаются в volume. Чистая база: `docker compose down -v`, затем снова `docker compose up --build -d`.
