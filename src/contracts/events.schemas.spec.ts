import { betSettledV1Schema } from './bet-settled.v1.schema';
import { betRollbackV1Schema } from './bet-rollback.v1.schema';

const settled = {
  eventId: '4bf9e3f0-2899-4c0c-9fb0-0445674f6c6d',
  betId: 'c5b62a94-6e8d-4c87-9575-97332230dd7a',
  playerId: '9f9af7e9-46d3-4f90-bd4a-caf9d024f704',
  currency: 'EUR',
  stake: 10,
  winAmount: 25.5,
  settledAt: '2026-01-01T10:00:00.000Z',
};

describe('event contracts', () => {
  it('accepts a valid bet.settled v1 event', () => {
    expect(betSettledV1Schema.safeParse(settled).success).toBe(true);
  });

  it('rejects unknown fields for bet.settled (strict contract)', () => {
    expect(betSettledV1Schema.safeParse({ ...settled, futureField: true }).success).toBe(false);
  });

  it('rejects missing required fields for bet.settled', () => {
    const { winAmount: _ignored, ...invalid } = settled;
    expect(betSettledV1Schema.safeParse(invalid).success).toBe(false);
  });

  it('accepts the assignment payload without eventId', () => {
    const { eventId: _eventId, ...assignment } = settled;
    expect(betSettledV1Schema.safeParse(assignment).success).toBe(true);
  });

  it('accepts decimal amounts as strings', () => {
    expect(betSettledV1Schema.safeParse({ ...settled, stake: '10.00', winAmount: '25.50' }).success).toBe(true);
  });

  it('accepts currency codes of 3 to 10 letters, including USDT', () => {
    expect(betSettledV1Schema.safeParse({ ...settled, currency: 'USDT' }).success).toBe(true);
    expect(betSettledV1Schema.safeParse({ ...settled, currency: 'US' }).success).toBe(false);
    expect(betSettledV1Schema.safeParse({ ...settled, currency: 'usd' }).success).toBe(false);
  });

  it('reads a settledAt without a timezone as UTC and keeps an explicit offset', () => {
    const naive = betSettledV1Schema.parse({ ...settled, settledAt: '2026-01-01T10:00:00' });
    const offset = betSettledV1Schema.parse({ ...settled, settledAt: '2026-01-01T10:00:00+03:00' });
    expect(naive.settledAt).toBe('2026-01-01T10:00:00Z');
    expect(offset.settledAt).toBe('2026-01-01T10:00:00+03:00');
    expect(betSettledV1Schema.safeParse({ ...settled, settledAt: 'not-a-date' }).success).toBe(false);
  });

  it('accepts a rollback without eventId', () => {
    expect(betRollbackV1Schema.safeParse({ betId: settled.betId, playerId: settled.playerId }).success).toBe(true);
  });

  it('accepts additional fields for bet.rollback (forward-compatible contract)', () => {
    expect(betRollbackV1Schema.safeParse({
      eventId: settled.eventId,
      betId: settled.betId,
      playerId: settled.playerId,
      futureField: 'ignored',
      currency: 'EUR',
      winAmount: 100,
    }).success).toBe(true);
  });
});
