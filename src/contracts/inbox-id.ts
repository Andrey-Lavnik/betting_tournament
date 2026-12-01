import { createHash } from 'node:crypto';

const DNS_NAMESPACE = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');

type InboxEvent = { eventId?: string; betId: string };

/** Inbox key for bet.settled. The assignment payload has no eventId, so betId is the dedupe key. */
export function settledInboxId(event: InboxEvent): string {
  return event.eventId ?? event.betId;
}

/**
 * Inbox key for bet.rollback. eventId identifies one message, so a rollback never
 * reuses the settlement key. The same eventId on both events stays two inbox rows.
 * A repeated rollback of the same message still hashes to the same key.
 */
export function rollbackInboxId(event: InboxEvent): string {
  if (event.eventId) return uuidV5(`rollback-event:${event.eventId}`);
  return uuidV5(`rollback:${event.betId}`);
}

function uuidV5(name: string): string {
  const hash = createHash('sha1').update(Buffer.concat([DNS_NAMESPACE, Buffer.from(name)])).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
