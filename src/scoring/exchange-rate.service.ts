import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { UnprocessableEventError } from '../common/errors';

@Injectable()
export class ExchangeRateService implements OnModuleInit {
  private rates = new Map<string, string>();

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    const file = this.config.get<string>('EXCHANGE_RATES_FILE', './config/exchange-rates.yaml');
    const parsed: unknown = parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Exchange-rate config must be a mapping: ${file}`);
    }

    for (const [currency, rawRate] of Object.entries(parsed)) {
      const rate = String(rawRate);
      if (!/^[A-Z]{3,10}$/.test(currency) || !/^\d+(\.\d+)?$/.test(rate) || Number(rate) <= 0) {
        throw new Error(`Invalid exchange rate entry: ${currency}=${rate}`);
      }
      this.rates.set(currency, rate);
    }

    if (!this.rates.has('USD')) throw new Error('Exchange-rate config must define USD: "1"');
  }

  rateFor(currency: string): string {
    const rate = this.rates.get(currency);
    if (!rate) throw new UnprocessableEventError(`Unsupported currency: ${currency}`);
    return rate;
  }
}
