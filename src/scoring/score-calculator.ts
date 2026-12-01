import Decimal from 'decimal.js';

/** Converts a settled win amount to USD points, rounded to four decimals. */
export function calculateUsdPoints(winAmount: number | string, usdRate: string | number): string {
  return new Decimal(String(winAmount))
    .mul(new Decimal(String(usdRate)))
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    .toFixed(4);
}

/** Stores a contract amount as NUMERIC(20,4) text. */
export function formatMoney(amount: number | string): string {
  return new Decimal(String(amount)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}
