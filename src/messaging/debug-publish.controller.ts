import { BadRequestException, Controller, NotFoundException, Post, Body } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { betRollbackV1Schema } from '../contracts/bet-rollback.v1.schema';
import { betSettledV1Schema } from '../contracts/bet-settled.v1.schema';
import { rollbackInboxId, settledInboxId } from '../contracts/inbox-id';
import { BET_ROLLBACK_ROUTING_KEY, BET_SETTLED_ROUTING_KEY } from '../contracts/routing-keys';
import { BetPublisherService } from './bet-publisher.service';

const requestSchema = z.object({
  routingKey: z.enum([BET_SETTLED_ROUTING_KEY, BET_ROLLBACK_ROUTING_KEY]),
  payload: z.unknown(),
}).strict();

@Controller('debug')
export class DebugPublishController {

  constructor(
    private readonly publisher: BetPublisherService,
    private readonly config: ConfigService,
    private readonly logger: PinoLogger,
  ) { this.logger.setContext(DebugPublishController.name); }

  @Post('publish')
  async publish(@Body() body: unknown) {
    if (this.config.get('NODE_ENV') === 'production') throw new NotFoundException();
    const request = requestSchema.safeParse(body);
    if (!request.success) throw new BadRequestException(request.error.issues);

    const { routingKey, payload } = request.data;
    const parsed = routingKey === BET_SETTLED_ROUTING_KEY
      ? betSettledV1Schema.safeParse(payload)
      : betRollbackV1Schema.safeParse(payload);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues);

    const eventId = routingKey === BET_SETTLED_ROUTING_KEY
      ? settledInboxId(parsed.data)
      : rollbackInboxId(parsed.data);
    await this.publisher.publish(routingKey, eventId, parsed.data);
    this.logger.info({ eventId, routingKey }, 'Debug event published with publisher confirm');
    return { accepted: true, eventId, routingKey };
  }
}
