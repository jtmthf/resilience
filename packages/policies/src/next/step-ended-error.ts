import { ResilienceError } from '@resiliencejs/cancellation'

// Shared by every installed copy of the package. A change to what it guarantees needs a new one.
const STEP_ENDED_ERROR = Symbol.for('@resiliencejs/StepEndedError')

/** A custom step called `next` after it had returned its result. Nothing was run. */
export class StepEndedError extends ResilienceError {
  readonly code = 'ERR_STEP_ENDED'

  constructor(message = 'A custom step called next() after it had ended') {
    super(message)
    this.name = 'StepEndedError'
  }

  static {
    Object.defineProperty(this.prototype, STEP_ENDED_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is StepEndedError {
    return typeof value === 'object' && value !== null && STEP_ENDED_ERROR in value
  }
}
