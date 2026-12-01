import { Injectable, OnModuleInit } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { Channel, ConsumeMessage } from 'amqplib';
import { ZodError } from 'zod';
import { UnprocessableEventError } from '../common/errors';
import { betRollbackV1Schema } from '../contracts/bet-rollback.v1.schema';
import { betSettledV1Schema } from '../contracts/bet-settled.v1.schema';
import { BET_ROLLBACK_ROUTING_KEY, BET_SETTLED_ROUTING_KEY } from '../contracts/routing-keys';
import { MetricsService } from '../observability/metrics.service';
import { BetEventHandlerService } from '../scoring/bet-event-handler.service';
import { RabbitMqService } from './rabbitmq.service';

@Injectable()
export class EventConsumerService implements OnModuleInit {

  constructor(
    private readonly rabbit: RabbitMqService,
    private readonly handler: BetEventHandlerService,
    private readonly metrics: MetricsService,
    private readonly logger: PinoLogger,
  ) { this.logger.setContext(EventConsumerService.name); }

  onModuleInit(): void {
    this.rabbit.setMessageHandler((message, channel) => this.process(message, channel));
    this.rabbit.start();
  }

  private async process(message: ConsumeMessage, channel: Channel): Promise<void> {
    const routingKey = message.fields.routingKey;
    const eventType = routingKey === BET_SETTLED_ROUTING_KEY ? 'bet.settled'
      : routingKey === BET_ROLLBACK_ROUTING_KEY ? 'bet.rollback' : 'unknown';
    const started = process.hrtime.bigint();
    this.metrics.consumerInFlight.inc();

    try {
      let body: unknown;
      try {
        body = JSON.parse(message.content.toString('utf8')) as unknown;
      } catch {
        throw new UnprocessableEventError('Message body is not valid JSON');
      }

      if (routingKey === BET_SETTLED_ROUTING_KEY) {
        const parsed = betSettledV1Schema.safeParse(body);
        if (!parsed.success) throw this.contractError(parsed.error);
        await this.handler.handleSettled(parsed.data);
      } else if (routingKey === BET_ROLLBACK_ROUTING_KEY) {
        const parsed = betRollbackV1Schema.safeParse(body);
        if (!parsed.success) throw this.contractError(parsed.error);
        await this.handler.handleRollback(parsed.data);
      } else {
        throw new UnprocessableEventError(`Unsupported routing key: ${routingKey}`);
      }

      channel.ack(message);
      this.metrics.consumerProcessed.inc({ event_type: eventType, status: 'ok' });
    } catch (error) {
      const correlationId = message.properties.messageId ?? 'unknown';
      if (error instanceof UnprocessableEventError || error instanceof ZodError) {
        const reason = error instanceof UnprocessableEventError ? error.reason : 'contract';
        this.logger.error({
          correlation_id: correlationId,
          eventId: correlationId,
          routingKey,
          reason,
          payload: message.content.toString('utf8'),
          err: error,
        }, reason === 'resettlement'
          ? 'Resettlement is unsupported; rejecting message to DLQ'
          : 'Contract error; rejecting message to DLQ');
        this.metrics.consumerProcessed.inc({ event_type: eventType, status: 'dlq' });
        this.metrics.dlqMessages.inc({ reason });
        channel.nack(message, false, false);
      } else {
        const deliveryCount = Number(message.properties.headers?.['x-delivery-count'] ?? 0);
        const exhausted = deliveryCount >= 2;
        const logFields = {
          correlation_id: correlationId,
          eventId: correlationId,
          routingKey,
          deliveryCount,
          severity: exhausted ? 'critical' : 'warning',
          err: error,
        };
        if (exhausted) {
          this.logger.error(logFields, 'Poison message; rejecting to DLQ');
          this.metrics.consumerProcessed.inc({ event_type: eventType, status: 'dlq' });
          this.metrics.dlqMessages.inc({ reason: 'retry_exhausted' });
          channel.nack(message, false, false);
        } else {
          this.logger.warn(logFields, 'Transient processing failure; requeueing');
          this.metrics.consumerProcessed.inc({ event_type: eventType, status: 'retry' });
          channel.nack(message, false, true);
        }
      }
    } finally {
      this.metrics.consumerInFlight.dec();
      this.metrics.consumerDuration.observe({ event_type: eventType }, Number(process.hrtime.bigint() - started) / 1e9);
    }
  }

  private contractError(error: ZodError): UnprocessableEventError {
    return new UnprocessableEventError(error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
  }
}
