export const BET_SETTLED_ROUTING_KEY = 'bet.settled' as const;
export const BET_ROLLBACK_ROUTING_KEY = 'bet.rollback' as const;

export type BetRoutingKey =
  | typeof BET_SETTLED_ROUTING_KEY
  | typeof BET_ROLLBACK_ROUTING_KEY;

export const BET_ROUTING_KEYS: readonly BetRoutingKey[] = [
  BET_SETTLED_ROUTING_KEY,
  BET_ROLLBACK_ROUTING_KEY,
];
