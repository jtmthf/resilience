import { ResilienceError } from '@resiliencejs/cancellation'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const CLOSED_ERROR = Symbol.for('@resiliencejs/ClosedError')

/** The reason a closed synchronization primitive rejects a wait. */
export class ClosedError extends ResilienceError {
  readonly code = 'ERR_CLOSED'

  constructor(message = 'The synchronization primitive was closed') {
    super(message)
    this.name = 'ClosedError'
  }

  static {
    // Defined on the prototype so subclasses inherit it and instances stay clean.
    Object.defineProperty(this.prototype, CLOSED_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is ClosedError {
    return typeof value === 'object' && value !== null && CLOSED_ERROR in value
  }
}

const BROKEN_BARRIER_ERROR = Symbol.for('@resiliencejs/BrokenBarrierError')

/**
 * The reason a barrier rejects the peers of an interrupted participant and
 * later arrivals. The `cause` is that participant's reason, or absent if a
 * reset broke the round.
 */
export class BrokenBarrierError extends ResilienceError {
  readonly code = 'ERR_BROKEN_BARRIER'

  constructor(message = 'The barrier was broken', options?: ErrorOptions) {
    super(message, options)
    this.name = 'BrokenBarrierError'
  }

  static {
    // Defined on the prototype so subclasses inherit it and instances stay clean.
    Object.defineProperty(this.prototype, BROKEN_BARRIER_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is BrokenBarrierError {
    return typeof value === 'object' && value !== null && BROKEN_BARRIER_ERROR in value
  }
}

const LEASE_RELEASED_ERROR = Symbol.for('@resiliencejs/LeaseReleasedError')

/** Reading a resource after its lease ended. */
export class LeaseReleasedError extends ResilienceError {
  readonly code = 'ERR_LEASE_RELEASED'

  constructor(message = 'The lease was released') {
    super(message)
    this.name = 'LeaseReleasedError'
  }

  static {
    // Defined on the prototype so subclasses inherit it and instances stay clean.
    Object.defineProperty(this.prototype, LEASE_RELEASED_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is LeaseReleasedError {
    return typeof value === 'object' && value !== null && LEASE_RELEASED_ERROR in value
  }
}
