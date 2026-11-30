import { rowsAffected } from './bet-event-handler.service';

describe('rowsAffected', () => {
  it('reads the row count from a TypeORM UPDATE result', () => {
    expect(rowsAffected([[], 0])).toBe(0);
    expect(rowsAffected([[{ player_id: '9f9af7e9-46d3-4f90-bd4a-caf9d024f704' }], 1])).toBe(1);
  });

  it('counts INSERT and SELECT rows directly', () => {
    expect(rowsAffected([])).toBe(0);
    expect(rowsAffected([{ event_id: '4bf9e3f0-2899-4c0c-9fb0-0445674f6c6d' }])).toBe(1);
  });
});