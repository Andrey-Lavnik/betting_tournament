import { Module } from '@nestjs/common';
import { BetEventHandlerService } from './bet-event-handler.service';
import { ExchangeRateService } from './exchange-rate.service';
import { MaintenanceService } from './maintenance.service';

@Module({
  providers: [BetEventHandlerService, ExchangeRateService, MaintenanceService],
  exports: [BetEventHandlerService, ExchangeRateService],
})
export class ScoringModule {}
