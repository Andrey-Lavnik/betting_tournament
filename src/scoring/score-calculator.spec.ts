import { calculateUsdPoints } from './score-calculator';

describe('calculateUsdPoints', () => {
  it('converts the win amount, not the stake', () => {
    expect(calculateUsdPoints(25, '1.08')).toBe('27.0000');
  });

  it('rounds to four decimal places using half-up rounding', () => {
    expect(calculateUsdPoints('1.23456', '1')).toBe('1.2346');
  });

  it('keeps decimal arithmetic deterministic', () => {
    expect(calculateUsdPoints('0.1', '0.2')).toBe('0.0200');
  });
});
