import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { ConfigService } from '@nestjs/config';
import amqp, { Channel, ChannelModel, ConfirmChannel, ConsumeMessage } from 'amqplib';
import { MetricsService } from '../observability/metrics.service';
import { assertMessagingTopology, SETTLED_QUEUE } from './topology';

export type MessageHandler = (message: ConsumeMessage, channel: Channel) => Promise<void>;

type ConsumerRegistration = { channel: Channel; tag: string };

@Injectable()
export class RabbitMqService implements OnModuleDestroy {
  private connection?: ChannelModel;
  private publisherChannel?: ConfirmChannel;
  private consumerChannels: Channel[] = [];
  private readonly consumerRegistrations: ConsumerRegistration[] = [];
  private messageHandler?: MessageHandler;
  private reconnectTimer?: NodeJS.Timeout;
  private metricsTimer?: NodeJS.Timeout;
  private reconnectAttempt = 0;
  private running = false;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
    private readonly logger: PinoLogger,
  ) { this.logger.setContext(RabbitMqService.name); }

  setMessageHandler(handler: MessageHandler): void {
    this.messageHandler = handler;
    if (this.consumerChannels.length > 0) void this.startConsumers();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.connect();
  }

  get isConnected(): boolean {
    return Boolean(
      this.connection
      && this.publisherChannel
      && this.consumerChannels.length === this.config.get<number>('CONSUMER_COUNT', 2)
      && this.consumerRegistrations.length === this.config.get<number>('CONSUMER_COUNT', 2),
    );
  }

  async publish(routingKey: string, eventId: string, payload: unknown): Promise<void> {
    const channel = this.publisherChannel;
    if (!channel) throw new Error('RabbitMQ publisher is not connected');
    const body = Buffer.from(JSON.stringify(payload));
    const start = process.hrtime.bigint();
    try {
      await new Promise<void>((resolve, reject) => {
        channel.publish('bets', routingKey, body, {
          persistent: true,
          contentType: 'application/json',
          messageId: eventId,
          timestamp: Math.floor(Date.now() / 1000),
          type: routingKey,
          headers: { schemaVersion: 1 },
        }, (error) => error ? reject(error) : resolve());
      });
      this.metrics.publisherConfirms.inc({ status: 'confirmed' });
    } catch (error) {
      this.metrics.publisherConfirms.inc({ status: 'failed' });
      throw error;
    } finally {
      this.logger.debug({ duration_ms: Number(process.hrtime.bigint() - start) / 1e6, routingKey }, 'RabbitMQ publish finished');
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.running = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.metricsTimer) clearInterval(this.metricsTimer);

    await Promise.allSettled(this.consumerRegistrations.map(({ channel, tag }) => channel.cancel(tag)));
    await Promise.allSettled([...this.inFlight]);
    const channels = [
      ...this.consumerChannels.map((channel) => channel.close()),
      this.publisherChannel?.close(),
    ].filter(Boolean) as Promise<void>[];
    await Promise.allSettled(channels);
    try { await this.connection?.close(); } catch { /* already closed */ }
    this.consumerChannels = [];
    this.consumerRegistrations.length = 0;
    this.publisherChannel = undefined;
    this.connection = undefined;
  }

  private async connect(): Promise<void> {
    if (!this.running || this.connection) return;
    try {
      const connection = await amqp.connect(this.config.getOrThrow<string>('RABBITMQ_URL'));
      this.connection = connection;
      connection.on('error', (error) => this.logger.warn({ err: error }, 'RabbitMQ connection error'));
      connection.on('close', () => {
        this.connection = undefined;
        this.publisherChannel = undefined;
        this.consumerChannels = [];
        this.consumerRegistrations.length = 0;
        this.metrics.degraded.set({ component: 'rabbitmq' }, 1);
        this.logger.warn('RabbitMQ connection closed');
        this.scheduleReconnect();
      });

      const publisher = await connection.createConfirmChannel();
      await assertMessagingTopology(publisher);
      const consumerCount = this.config.get<number>('CONSUMER_COUNT', 2);
      const consumers: Channel[] = [];
      for (let index = 0; index < consumerCount; index += 1) {
        const consumer = await connection.createChannel();
        await consumer.prefetch(20, false);
        consumers.push(consumer);
      }

      this.publisherChannel = publisher;
      this.consumerChannels = consumers;
      this.reconnectAttempt = 0;
      this.metrics.degraded.set({ component: 'rabbitmq' }, 0);
      this.logger.info({ consumers: consumerCount, prefetch: 20 }, 'RabbitMQ topology asserted; channels ready');
      await this.startConsumers();
      this.startQueueMetricsPolling();
    } catch (error) {
      this.logger.error({ err: error }, 'RabbitMQ connect failed; retry scheduled');
      try { await this.connection?.close(); } catch { /* ignore */ }
      this.connection = undefined;
      this.publisherChannel = undefined;
      this.consumerChannels = [];
      this.consumerRegistrations.length = 0;
      this.metrics.degraded.set({ component: 'rabbitmq' }, 1);
      this.scheduleReconnect();
    }
  }

  private async startConsumers(): Promise<void> {
    if (!this.messageHandler || this.consumerChannels.length === 0 || this.consumerRegistrations.length > 0) return;
    for (const channel of this.consumerChannels) {
      const result = await channel.consume(SETTLED_QUEUE, (message) => {
        if (!message) return;
        const task = this.messageHandler!(message, channel).catch((error: unknown) => {
          this.logger.error({ err: error, routingKey: message.fields.routingKey }, 'Unhandled consumer callback failure');
          try { channel.nack(message, false, true); } catch { /* channel closed */ }
        });
        this.inFlight.add(task);
        void task.then(() => this.inFlight.delete(task));
      }, { noAck: false });
      this.consumerRegistrations.push({ channel, tag: result.consumerTag });
    }
    this.logger.info({ consumers: this.consumerRegistrations.length, queue: SETTLED_QUEUE }, 'RabbitMQ consumers started');
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    const delay = Math.min(1_000 * (2 ** this.reconnectAttempt), 15_000);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  private startQueueMetricsPolling(): void {
    if (this.metricsTimer) clearInterval(this.metricsTimer);
    const interval = this.config.get<number>('RABBITMQ_METRICS_POLL_MS', 10_000);
    void this.pollQueueMetrics();
    this.metricsTimer = setInterval(() => void this.pollQueueMetrics(), interval);
    this.metricsTimer.unref();
  }

  private async pollQueueMetrics(): Promise<void> {
    const base = this.config.get<string>('RABBITMQ_MANAGEMENT_URL');
    if (!base) return;
    const user = this.config.get<string>('RABBITMQ_USER', 'guest');
    const password = this.config.get<string>('RABBITMQ_PASSWORD', 'guest');
    const auth = Buffer.from(`${user}:${password}`).toString('base64');
    try {
      const response = await fetch(`${base.replace(/\/$/, '')}/api/queues/%2F/${encodeURIComponent(SETTLED_QUEUE)}`, {
        headers: { authorization: `Basic ${auth}` },
        signal: AbortSignal.timeout(2_000),
      });
      if (!response.ok) throw new Error(`RabbitMQ management API returned ${response.status}`);
      const queue = await response.json() as { messages_ready?: number; messages_unacknowledged?: number };
      this.metrics.queueReady.set({ queue: SETTLED_QUEUE }, queue.messages_ready ?? 0);
      this.metrics.queueUnacked.set({ queue: SETTLED_QUEUE }, queue.messages_unacknowledged ?? 0);
    } catch (error) {
      this.logger.debug({ err: error }, 'Could not refresh RabbitMQ queue metrics');
    }
  }
}
