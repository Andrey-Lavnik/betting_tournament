import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { BetRoutingKey } from '../contracts/routing-keys';
import { RabbitMqService } from './rabbitmq.service';

@Injectable()
export class BetPublisherService {
  constructor(private readonly rabbit: RabbitMqService) {}

  async publish(routingKey: BetRoutingKey, eventId: string, payload: unknown): Promise<void> {
    try {
      await this.rabbit.publish(routingKey, eventId, payload);
    } catch (error) {
      throw new ServiceUnavailableException('RabbitMQ publisher is unavailable', { cause: error });
    }
  }
}
