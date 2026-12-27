import { decimalValue, type Rational } from '@resilience/decimal'
import { Duration, type DurationInput } from '@resilience/time'
import { describeType } from './describe-type.js'
import { normalizeDuration } from './require-duration.js'
import { defineSchedule, type Schedule } from './schedule.js'

export interface BackoffOptions {
  /**
   * The longest delay, at least the initial one. Growth stops there and every
   * later recurrence repeats it. Without a maximum, delays grow indefinitely.
   */
  readonly maximum?: DurationInput | undefined
}

export interface ExponentialOptions extends BackoffOptions {
  /** The finite growth factor, greater than one. Defaults to 2. */
  readonly factor?: number | undefined
}

export interface LinearOptions extends BackoffOptions {
  readonly initial: DurationInput
  readonly increment: DurationInput
}

/** Lengthens each successive delay by the same positive increment. */
export function linear({ initial, increment, maximum }: LinearOptions): Schedule {
  const from = normalizeDuration(initial)
  const by = normalizeDuration(increment)
  requirePositive(by, 'Increment')
  return growing({ initial: from, maximum: normalizeMaximum(maximum) }, () =>
    linearTerms({ initial: from, increment: by }),
  )
}

/**
 * Multiplies each successive delay by the same factor, which is read by its
 * shortest decimal representation. Each exact term is rounded up to a whole
 * nanosecond independently, so rounding never compounds.
 */
export function exponential(initial: DurationInput, options: ExponentialOptions = {}): Schedule {
  const ratio = growthRatio(options.factor ?? 2)
  const from = normalizeDuration(initial)
  return growing({ initial: from, maximum: normalizeMaximum(options.maximum) }, () =>
    exponentialTerms(from, ratio),
  )
}

/** Emits the initial delay twice, then the sum of the two preceding delays. */
export function fibonacci(initial: DurationInput, options: BackoffOptions = {}): Schedule {
  const from = normalizeDuration(initial)
  return growing({ initial: from, maximum: normalizeMaximum(options.maximum) }, () =>
    fibonacciTerms(from),
  )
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
  if (Duration.compare(maximum, initial) < 0) {
    throw new RangeError(
      `Maximum delay must be at least the initial delay ${initial.toString()}, received ${maximum.toString()}`,
    )
  }
}

function normalizeMaximum(maximum: DurationInput | undefined): Duration | undefined {
  return maximum === undefined ? undefined : normalizeDuration(maximum)
}

function growing(
  { initial, maximum }: { initial: Duration; maximum: Duration | undefined },
  progression: () => Terms,
): Schedule {
  if (maximum === undefined) requirePositive(initial, 'Initial delay')
  else requireBackoffBounds({ initial, maximum })
  return defineSchedule({
    initialize: () => (maximum === undefined ? progression() : saturating(progression(), maximum)),
    step: (terms) => ({ type: 'continue', delay: terms.next().value }),
    ignoresElapsed: true,
  })
}

/** Abandons the progression at its first term to reach the maximum, so no later term is computed. */
function* saturating(terms: Terms, maximum: Duration): Terms {
  for (const term of terms) {
    if (Duration.compare(term, maximum) >= 0) break
    yield term
  }
  for (;;) yield maximum
}

function* linearTerms({ initial, increment }: { initial: Duration; increment: Duration }): Terms {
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

function requirePositive(value: Duration, label: string): void {
  if (Duration.compare(value, Duration.zero) === 0) {
    throw new RangeError(`${label} must be positive, received PT0S`)
  }
}
