import { decimalValue, type Rational } from '@resilience/decimal'
import { Duration } from '@resilience/time'
import { describeType } from './describe-type.js'
import { requireDuration } from './require-duration.js'
import { createSchedule, type Schedule } from './schedule.js'

export interface BackoffOptions {
  /**
   * The longest delay, at least the initial one. Growth stops there and every
   * later recurrence repeats it. Without a maximum, delays grow indefinitely.
   */
  readonly maximum?: Duration | undefined
}

export interface ExponentialOptions extends BackoffOptions {
  /** The finite growth factor, greater than one. Defaults to 2. */
  readonly factor?: number | undefined
}

export interface LinearOptions extends BackoffOptions {
  readonly initial: Duration
  readonly increment: Duration
}

/** Lengthens each successive delay by the same positive increment. */
export function linear({ initial, increment, maximum }: LinearOptions): Schedule {
  requirePositive(increment, 'Increment')
  return growing({ initial, maximum }, () => linearTerms({ initial, increment }))
}

/**
 * Multiplies each successive delay by the same factor, which is read by its
 * shortest decimal representation. Each exact term is rounded up to a whole
 * nanosecond independently, so rounding never compounds.
 */
export function exponential(initial: Duration, options: ExponentialOptions = {}): Schedule {
  const ratio = growthRatio(options.factor ?? 2)
  return growing({ initial, maximum: options.maximum }, () => exponentialTerms(initial, ratio))
}

/** Emits the initial delay twice, then the sum of the two preceding delays. */
export function fibonacci(initial: Duration, options: BackoffOptions = {}): Schedule {
  return growing({ initial, maximum: options.maximum }, () => fibonacciTerms(initial))
}

/** An endless progression that computes each term only when it is needed. */
type Terms = Generator<Duration, never>

export function requireBackoffBounds({
  initial,
  maximum,
}: {
  initial: Duration
  maximum: Duration
}): void {
  requirePositive(initial, 'Initial delay')
  if (Duration.compare(requireDuration(maximum), initial) < 0) {
    throw new RangeError(
      `Maximum delay must be at least the initial delay ${initial.toString()}, received ${maximum.toString()}`,
    )
  }
}

function growing(
  { initial, maximum }: BackoffOptions & { initial: Duration },
  progression: () => Terms,
): Schedule {
  if (maximum === undefined) requirePositive(initial, 'Initial delay')
  else requireBackoffBounds({ initial, maximum })
  return createSchedule(
    () => (maximum === undefined ? progression() : saturating(progression(), maximum)),
    (terms) => ({ type: 'continue', delay: terms.next().value }),
  )
}

/** Abandons the progression at its first term to reach the maximum, so no later term is computed. */
function* saturating(terms: Terms, maximum: Duration): Terms {
  for (const term of terms) {
    if (Duration.compare(term, maximum) >= 0) break
    yield term
  }
  for (;;) yield maximum
}

function* linearTerms({ initial, increment }: LinearOptions): Terms {
  for (let delay = initial; ; delay = delay.add(increment)) yield delay
}

function* exponentialTerms(initial: Duration, ratio: Rational): Terms {
  let numerator = initial.nanoseconds
  let denominator = 1n
  for (;;) {
    yield Duration.nanoseconds((numerator + denominator - 1n) / denominator)
    numerator *= ratio.numerator
    denominator *= ratio.denominator
  }
}

function* fibonacciTerms(initial: Duration): Terms {
  let previous = Duration.zero
  let delay = initial
  for (;;) {
    yield delay
    const next = previous.add(delay)
    previous = delay
    delay = next
  }
}

/** Reads a finite factor greater than one exactly. */
function growthRatio(factor: unknown): Rational {
  if (typeof factor !== 'number') {
    throw new TypeError(
      `Expected an exponential factor as a number, received ${describeType(factor)}`,
    )
  }
  if (!(factor > 1 && Number.isFinite(factor))) {
    throw new RangeError(`Exponential factor must be finite and greater than 1, received ${factor}`)
  }
  return decimalValue(factor)
}

function requirePositive(value: unknown, label: string): void {
  if (Duration.compare(requireDuration(value), Duration.zero) === 0) {
    throw new RangeError(`${label} must be positive, received PT0S`)
  }
}
