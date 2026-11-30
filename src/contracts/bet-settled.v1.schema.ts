import { z } from 'zod';

/** JSON numbers are accepted; decimal strings avoid binary float before scoring. */
export const decimalMoneySchema = z.union([
  z.number().finite().nonnegative(),
  z.string().regex(/^\d+(\.\d+)?$/, 'amount must be a non-negative decimal'),
]);

export const betSettledV1Schema = z.object({
  eventId: z.string().uuid().optional(),
  betId: z.string().uuid(),
  playerId: z.string().uuid(),
  currency: z.string().regex(/^[A-Z]{3}$/, 'currency must be an uppercase ISO-like code'),
  stake: decimalMoneySchema,
  winAmount: decimalMoneySchema,
  settledAt: z.string().datetime({ offset: true }),
}).strict();

export type BetSettledV1 = z.infer<typeof betSettledV1Schema>;
