import { ResilienceError, type RepetitionDenialReason } from '@resiliencejs/core'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const EXHAUSTED_ERROR = Symbol.for('@resiliencejs/ExhaustedError')
const UNSAFE_TO_REPEAT_ERROR = Symbol.for('@resiliencejs/UnsafeToRepeatError')
const TIMED_OUT_ERROR = Symbol.for('@resiliencejs/TimedOutError')

/** An `err` that the work returned. A wrapper, so that `err(undefined)` differs from none. */
export interface LastErr<E> {
  readonly error: E
}

interface PolicyErrorOptions<E> extends ErrorOptions {
  readonly lastErr: LastErr<E> | undefined
}

// Defined on the prototype so subclasses inherit it and instances stay clean.
function identify(prototype: ResilienceError, identifier: symbol): void {
  Object.defineProperty(prototype, identifier, { value: true })
}

function hasIdentifier(value: unknown, identifier: symbol): boolean {
  return typeof value === 'object' && value !== null && identifier in value
}

/** A retry or poll ended because its limit or schedule permitted no more calls. */
export class ExhaustedError<E = unknown> extends ResilienceError {
  readonly code = 'ERR_RESULT_EXHAUSTED'

  /** The last `err` received. The message omits it because it can hold application data. */
  readonly lastErr: LastErr<E> | undefined

  constructor({ lastErr, ...options }: PolicyErrorOptions<E>) {
    super('The pipeline ran out of calls before the work succeeded', options)
    this.name = 'ExhaustedError'
    this.lastErr = lastErr
  }

  static {
    identify(this.prototype, EXHAUSTED_ERROR)
  }

  static override is(this: void, value: unknown): value is ExhaustedError {
    return hasIdentifier(value, EXHAUSTED_ERROR)
  }
}

interface UnsafeToRepeatErrorOptions<E> extends PolicyErrorOptions<E> {
  readonly reason: RepetitionDenialReason
}

/** A policy would have called the work again, but doing so could have been unsafe. */
export class UnsafeToRepeatError<E = unknown> extends ResilienceError {
  readonly code = 'ERR_RESULT_UNSAFE_TO_REPEAT'

  /** The safety rule that another attempt would have broken. */
  readonly reason: RepetitionDenialReason
  /** The last `err` received. The message omits it because it can hold application data. */
  readonly lastErr: LastErr<E> | undefined

  constructor({ reason, lastErr, ...options }: UnsafeToRepeatErrorOptions<E>) {
    super(`Repeating the operation would be unsafe (${reason})`, options)
    this.name = 'UnsafeToRepeatError'
    this.reason = reason
    this.lastErr = lastErr
  }

  static {
    identify(this.prototype, UNSAFE_TO_REPEAT_ERROR)
  }

  static override is(this: void, value: unknown): value is UnsafeToRepeatError {
    return hasIdentifier(value, UNSAFE_TO_REPEAT_ERROR)
  }
}

/** A timeout or deadline ended the operation. */
export class TimedOutError<E = unknown> extends ResilienceError {
  readonly code = 'ERR_RESULT_TIMED_OUT'

  /** The last `err` received in time. The message omits it because it can hold application data. */
  readonly lastErr: LastErr<E> | undefined

  constructor({ lastErr, ...options }: PolicyErrorOptions<E>) {
    super('The operation ran out of time', options)
    this.name = 'TimedOutError'
    this.lastErr = lastErr
  }

  static {
    identify(this.prototype, TIMED_OUT_ERROR)
  }

  static override is(this: void, value: unknown): value is TimedOutError {
    return hasIdentifier(value, TIMED_OUT_ERROR)
  }
}
