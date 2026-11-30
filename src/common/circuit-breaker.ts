import { CircuitOpenError } from './errors';

export type CircuitBreakerOptions = {
  failureThreshold: number;
  openMs: number;
};

/** Small async breaker. One probe is admitted after the open interval. */
export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private probeInFlight = false;

  constructor(private readonly options: CircuitBreakerOptions) {}

  get isOpen(): boolean {
    return this.openedAt > 0 && Date.now() - this.openedAt < this.options.openMs;
  }

  async execute<T>(operation: () => Promise<T>): Promise<T> {
    const open = this.openedAt > 0;
    const canProbe = open && Date.now() - this.openedAt >= this.options.openMs;

    if (open && !canProbe) throw new CircuitOpenError();
    if (canProbe && this.probeInFlight) throw new CircuitOpenError('Circuit breaker half-open probe is in flight');
    if (canProbe) this.probeInFlight = true;

    try {
      const result = await operation();
      this.failures = 0;
      this.openedAt = 0;
      return result;
    } catch (error) {
      this.failures += 1;
      if (canProbe || this.failures >= this.options.failureThreshold) {
        this.openedAt = Date.now();
      }
      throw error;
    } finally {
      if (canProbe) this.probeInFlight = false;
    }
  }
}
