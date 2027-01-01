import { ResilienceError } from '@resiliencejs/cancellation'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const WAITER_LIMIT_ERROR = Symbol.for('@resiliencejs/WaiterLimitError')
const QUEUE_FULL_ERROR = Symbol.for('@resiliencejs/QueueFullError')
const WAIT_EXPIRED_ERROR = Symbol.for('@resiliencejs/WaitExpiredError')

/** The reason a queue refuses a caller that would have to wait while too many others do. */
export class WaiterLimitError extends ResilienceError {
  readonly code = 'ERR_WAITER_LIMIT'

  constructor(message = 'Too many callers are already waiting') {
    super(message)
    this.name = 'WaiterLimitError'
  }

  static {
    // Defined on the prototype so subclasses inherit it and instances stay clean.
    Object.defineProperty(this.prototype, WAITER_LIMIT_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is WaiterLimitError {
    return typeof value === 'object' && value !== null && WAITER_LIMIT_ERROR in value
  }
}

/** The reason a full queue refuses a value if its overflow strategy rejects. The producer keeps the value. */
export class QueueFullError extends ResilienceError {
  readonly code = 'ERR_QUEUE_FULL'

  constructor(message = 'The queue is full') {
    super(message)
    this.name = 'QueueFullError'
  }

  static {
    Object.defineProperty(this.prototype, QUEUE_FULL_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is QueueFullError {
    return typeof value === 'object' && value !== null && QUEUE_FULL_ERROR in value
  }
}

/**
 * The reason a wait ends once its `maxWait` has passed. The deadline of a scope ends it with a
 * `DeadlineExceededError` instead.
 */
export class WaitExpiredError extends ResilienceError {
  readonly code = 'ERR_WAIT_EXPIRED'

  constructor(message = 'The wait took longer than its maxWait') {
    super(message)
    this.name = 'WaitExpiredError'
  }

  static {
    Object.defineProperty(this.prototype, WAIT_EXPIRED_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is WaitExpiredError {
    return typeof value === 'object' && value !== null && WAIT_EXPIRED_ERROR in value
  }
}
