import { rollbackInboxId, settledInboxId } from './inbox-id';

const betId = 'c5b62a94-6e8d-4c87-9575-97332230dd7a';
const eventId = '4bf9e3f0-2899-4c0c-9fb0-0445674f6c6d';

describe('inbox ids', () => {
  it('uses betId when a settlement has no eventId', () => {
    expect(settledInboxId({ betId })).toBe(betId);
  });

  it('keeps an explicit settlement eventId', () => {
    expect(settledInboxId({ betId, eventId })).toBe(eventId);
  });

  it('derives a stable rollback id that is not the betId', () => {
    const first = rollbackInboxId({ betId });
    const second = rollbackInboxId({ betId });
    expect(first).toBe(second);
    expect(first).not.toBe(betId);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('derives a rollback id from eventId so it cannot collide with settlement', () => {
    const rollback = rollbackInboxId({ betId, eventId });
    expect(rollback).toBe(rollbackInboxId({ betId, eventId }));
    expect(rollback).not.toBe(eventId);
    expect(rollback).not.toBe(settledInboxId({ betId, eventId }));
    expect(rollback).not.toBe(rollbackInboxId({ betId }));
    expect(rollback).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
