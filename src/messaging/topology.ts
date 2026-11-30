import { Channel } from 'amqplib';

export const BETS_EXCHANGE = 'bets';
export const BETS_DLX = 'bets.dlx';

/** Empty in the app. The compose test service sets `.test` so it does not share the app queue. */
const queueSuffix = process.env.QUEUE_SUFFIX ?? '';
export const SETTLED_QUEUE = `scoring.bets.settled${queueSuffix}`;
export const DLQ_QUEUE = `scoring.bets.dlq${queueSuffix}`;

export async function assertMessagingTopology(channel: Channel): Promise<void> {
  await channel.assertExchange(BETS_EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(BETS_DLX, 'topic', { durable: true });
  await channel.assertQueue(SETTLED_QUEUE, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-max-length': 1_000_000,
      'x-overflow': 'reject-publish',
      'x-delivery-limit': 3,
      'x-dead-letter-exchange': BETS_DLX,
      'x-dead-letter-routing-key': DLQ_QUEUE,
    },
  });
  await channel.assertQueue(DLQ_QUEUE, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
    },
  });
  await channel.bindQueue(SETTLED_QUEUE, BETS_EXCHANGE, 'bet.settled');
  await channel.bindQueue(SETTLED_QUEUE, BETS_EXCHANGE, 'bet.rollback');
  await channel.bindQueue(DLQ_QUEUE, BETS_DLX, DLQ_QUEUE);
}
