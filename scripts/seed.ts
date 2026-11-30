import 'reflect-metadata';
import amqp from 'amqplib';
import { randomUUID } from 'node:crypto';
import { assertMessagingTopology } from '../src/messaging/topology';

const rabbitUrl = process.env.RABBITMQ_URL ?? 'amqp://guest:guest@localhost:5672';
const count = Math.max(1, Number(process.env.SEED_COUNT ?? 10_000));
const playerCount = Math.max(1, Number(process.env.SEED_PLAYERS ?? 1_000));

async function main(): Promise<void> {
  const connection = await amqp.connect(rabbitUrl);
  const channel = await connection.createConfirmChannel();
  try {
    await assertMessagingTopology(channel);
    const players = Array.from({ length: playerCount }, () => randomUUID());
    const settled: Array<{ betId: string; playerId: string }> = [];
    let published = 0;

    for (let index = 0; index < count; index += 1) {
      const betId = randomUUID();
      const playerId = players[index % players.length];
      const currency = index % 5 === 0 ? 'EUR' : 'USD';
      const eventId = randomUUID();
      const payload = {
        eventId,
        betId,
        playerId,
        currency,
        stake: Number((1 + Math.random() * 50).toFixed(2)),
        winAmount: Number((0.1 + Math.random() * 100).toFixed(2)),
        settledAt: new Date().toISOString(),
      };
      channel.publish('bets', 'bet.settled', Buffer.from(JSON.stringify(payload)), {
        persistent: true,
        contentType: 'application/json',
        messageId: eventId,
        type: 'bet.settled',
      });
      settled.push({ betId, playerId });
      published += 1;

      if (published % 500 === 0) await channel.waitForConfirms();
    }

    const rollbackCount = Math.floor(count * 0.05);
    for (let index = 0; index < rollbackCount; index += 1) {
      const bet = settled[index];
      const eventId = randomUUID();
      const payload = {
        eventId,
        betId: bet.betId,
        playerId: bet.playerId,
        reason: 'seed-test-rollback',
      };
      channel.publish('bets', 'bet.rollback', Buffer.from(JSON.stringify(payload)), {
        persistent: true,
        contentType: 'application/json',
        messageId: eventId,
        type: 'bet.rollback',
      });
      published += 1;
      if (published % 500 === 0) await channel.waitForConfirms();
    }

    await channel.waitForConfirms();
    process.stdout.write(`Published ${count} settled and ${rollbackCount} rollback events (${published} total)\n`);
  } finally {
    await channel.close();
    await connection.close();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
