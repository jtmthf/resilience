import { ResilienceError } from '@resiliencejs/cancellation'
import type { Duration } from '@resiliencejs/time'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const POLLING_EXHAUSTED_ERROR = Symbol.for('@resiliencejs/PollingExhaustedError')

interface PollingExhaustedErrorOptions {
  readonly lastValue: unknown
  readonly observations: number
  readonly elapsed: Duration
}

/** The failure that polling reports when its limit or schedule ends it with the condition unmet. */
export class PollingExhaustedError extends ResilienceError {
  readonly code = 'ERR_POLLING_EXHAUSTED'

  /** The latest value observed. The message omits it because it can hold application data. */
  readonly lastValue: unknown
  /** Observations made by this policy invocation, including the first. */
  readonly observations: number
  /** Time since this policy invocation began. */
  readonly elapsed: Duration

  constructor({ lastValue, observations, elapsed }: PollingExhaustedErrorOptions) {
    super(
      `The polling condition was still unmet when polling ended (observations: ${observations})`,
    )
    this.name = 'PollingExhaustedError'
    this.lastValue = lastValue
    this.observations = observations
    this.elapsed = elapsed
  }

  static {
    // Defined on the prototype so subclasses inherit it and instances stay clean.
    Object.defineProperty(this.prototype, POLLING_EXHAUSTED_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is PollingExhaustedError {
    return typeof value === 'object' && value !== null && POLLING_EXHAUSTED_ERROR in value
  }
}
