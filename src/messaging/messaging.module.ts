import { Module } from '@nestjs/common';
import { ScoringModule } from '../scoring/scoring.module';
import { EventConsumerService } from './event-consumer.service';
import { BetPublisherService } from './bet-publisher.service';
import { RabbitMqService } from './rabbitmq.service';

@Module({
  imports: [ScoringModule],
  providers: [RabbitMqService, BetPublisherService, EventConsumerService],
  exports: [RabbitMqService, BetPublisherService],
})
export class MessagingModule {}
