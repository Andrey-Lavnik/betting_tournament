import { CircuitBreaker } from './circuit-breaker';
import { CircuitOpenError } from './errors';

describe('CircuitBreaker', () => {
  it('opens after the configured number of failures and allows a later probe', async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 2, openMs: 5 });
    const fail = async () => { throw new Error('offline'); };
    await expect(breaker.execute(fail)).rejects.toThrow('offline');
    await expect(breaker.execute(fail)).rejects.toThrow('offline');
    await expect(breaker.execute(async () => 'nope')).rejects.toBeInstanceOf(CircuitOpenError);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(breaker.execute(async () => 'ok')).resolves.toBe('ok');
  });
});
