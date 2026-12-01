export type EventRejectionReason = 'contract' | 'resettlement';

export class UnprocessableEventError extends Error {
  readonly reason: EventRejectionReason;

  constructor(message: string, reason: EventRejectionReason = 'contract') {
    super(message);
    this.name = 'UnprocessableEventError';
    this.reason = reason;
  }
}

export class CircuitOpenError extends Error {
  constructor(message = 'Circuit breaker is open') {
    super(message);
    this.name = 'CircuitOpenError';
  }
}
