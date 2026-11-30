import { EventEmitter } from 'node:events';
import { of } from 'rxjs';
import { MetricsInterceptor } from './metrics.interceptor';
import { MetricsService } from './metrics.service';

describe('MetricsInterceptor', () => {
  it('records the status code once, after the response is finished', () => {
    const metrics = new MetricsService();
    const requests = jest.spyOn(metrics.httpRequests, 'inc');
    const inFlight = jest.spyOn(metrics.httpInFlight, 'dec');
    const interceptor = new MetricsInterceptor(metrics);
    const raw = new EventEmitter();
    const reply = { statusCode: 200, raw };

    interceptor.intercept({
      switchToHttp: () => ({
        getRequest: () => ({ method: 'GET', url: '/leaderboard', routeOptions: { url: '/leaderboard' } }),
        getResponse: () => reply,
      }),
    } as never, { handle: () => of({ top: [] }) }).subscribe();

    reply.statusCode = 503;
    raw.emit('finish');
    raw.emit('close');

    expect(requests).toHaveBeenCalledTimes(1);
    expect(requests).toHaveBeenCalledWith({ route: '/leaderboard', method: 'GET', status: '503' });
    expect(inFlight).toHaveBeenCalledTimes(1);
  });
});
