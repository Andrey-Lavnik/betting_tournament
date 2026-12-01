import { ConfigService } from '@nestjs/config';
import { ExchangeRateService } from './exchange-rate.service';

describe('ExchangeRateService', () => {
  it('loads USDT as a configured rate', () => {
    const rates = new ExchangeRateService(new ConfigService({
      EXCHANGE_RATES_FILE: './config/exchange-rates.yaml',
    }));
    rates.onModuleInit();
    expect(rates.rateFor('USDT')).toBe('1');
    expect(rates.rateFor('EUR')).toBe('1.08');
  });
});
