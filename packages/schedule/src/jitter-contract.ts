import type { Duration } from '@resiliencejs/time'
import type { RandomSource } from './random.js'

/** Inputs for varying one recurrence delay. */
export interface JitterContext {
  readonly delay: Duration
  readonly random: RandomSource
  readonly previousDelay?: Duration | undefined
}

/** A reusable rule for randomly varying a delay. */
export interface Jitter {
  /** Returns a varied delay, given the last delay this driver emitted, if any. */
  readonly vary: (context: JitterContext) => Duration
}
