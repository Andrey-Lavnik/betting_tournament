import { z } from 'zod';

/** JSON numbers are accepted; decimal strings avoid binary float before scoring. */
export const decimalMoneySchema = z.union([
  z.number().finite().nonnegative(),
  z.string().regex(/^\d+(\.\d+)?$/, 'amount must be a non-negative decimal'),
]);

const naiveTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/;

/** A timestamp without a zone is UTC. An explicit offset is kept as sent. */
export const settledAtSchema = z.string().transform((value, ctx) => {
  const withZone = naiveTimestamp.test(value) ? `${value}Z` : value;
  const parsed = z.string().datetime({ offset: true }).safeParse(withZone);
  if (!parsed.success) {
    ctx.addIssue({ code: 'custom', message: 'settledAt must be an ISO-8601 datetime' });
    return z.NEVER;
  }
  return parsed.data;
});

export const betSettledV1Schema = z.object({
  eventId: z.string().uuid().optional(),
  betId: z.string().uuid(),
  playerId: z.string().uuid(),
  currency: z.string().regex(/^[A-Z]{3,10}$/, 'currency must be 3 to 10 uppercase letters'),
  stake: decimalMoneySchema,
  winAmount: decimalMoneySchema,
  settledAt: settledAtSchema,
}).strict();

export type BetSettledV1 = z.infer<typeof betSettledV1Schema>;
