import { Module } from '@nestjs/common';
import { MessagingModule } from './messaging.module';
import { DebugPublishController } from './debug-publish.controller';

@Module({ imports: [MessagingModule], controllers: [DebugPublishController] })
export class DebugModule {}
