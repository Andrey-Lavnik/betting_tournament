import { z } from 'zod';

export const betRollbackV1Schema = z.object({
  eventId: z.string().uuid().optional(),
  betId: z.string().uuid(),
  playerId: z.string().uuid(),
  reason: z.string().max(500).optional(),
}).passthrough();

export type BetRollbackV1 = z.infer<typeof betRollbackV1Schema>;
