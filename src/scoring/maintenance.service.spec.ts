import { ConfigService } from '@nestjs/config';
import { MaintenanceService } from './maintenance.service';

const logger = {
  setContext: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as never;

describe('MaintenanceService schedule', () => {
  let service: MaintenanceService;

  beforeEach(() => {
    jest.useFakeTimers();
    service = new MaintenanceService(
      new ConfigService({ MV_REFRESH_DATABASE_URL: 'postgresql://mv_refresher:secret@127.0.0.1:1/scoring' }),
      {} as never,
      { mvRefreshDuration: { observe: () => undefined }, mvRefreshAge: { set: () => undefined } } as never,
      logger,
    );
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    jest.useRealTimers();
  });

  it('collapses a burst of score changes into one refresh', async () => {
    const refresh = jest.spyOn(service, 'refreshLeaderboardView').mockResolvedValue(undefined);
    service.scheduleLeaderboardRefresh();
    service.scheduleLeaderboardRefresh();
    await jest.advanceTimersByTimeAsync(1_999);
    expect(refresh).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
