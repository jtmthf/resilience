import { decimalValue } from '@resilience/decimal'
import { Duration } from '@resilience/time'
import { requireBackoffBounds } from './backoff.js'
import { describeType } from './describe-type.js'
import { immediate } from './fixed.js'
import type { RandomSource } from './random.js'
import { requireDuration } from './require-duration.js'
import { requireSample } from './require-sample.js'
import { createSchedule, type Schedule } from './schedule.js'

/** A reusable rule for randomly varying a delay. */
export interface Jitter {
  /** Returns a varied delay, given the last delay this driver emitted, if any. */
  readonly vary: (delay: Duration, random: RandomSource, previousDelay?: Duration) => Duration
}

/**
 * Varies every delay that a schedule emits. Samples come from the random source
 * injected into each driver. The wrapped schedule never observes the varied
 * delays, and once it stops nothing more is drawn.
 */
export function jittered<Input>(schedule: Schedule<Input>, jitter: Jitter): Schedule<Input> {
  requireJitter(jitter)
  return createSchedule(
    (environment) => ({ driver: schedule.driver(environment), random: environment.random }),
    ({ driver, random }, { input, previousDelay }) => {
      const decision = driver.next(input)
      if (decision.type === 'stop') return decision
      return { type: 'continue', delay: jitter.vary(decision.delay, random, previousDelay) }
    },
  )
}

export interface DecorrelatedOptions {
  /** Cap applied after sampling, at least as long as the base. */
  readonly maximum: Duration
}

/** Replaces each permitted delay with a sample based on this driver's previous output. */
export function decorrelatedJitter(base: Duration, { maximum }: DecorrelatedOptions): Jitter {
  requireBackoffBounds(base, maximum)
  return Object.freeze({
    vary(_delay: Duration, random: RandomSource, previousDelay = base): Duration {
      const previous = requireDuration(previousDelay).nanoseconds
      if (previous < base.nanoseconds || previous > maximum.nanoseconds) {
        throw new RangeError('Previous delay must be between the base and maximum')
      }
      const sample = decimalValue(requireSample(random.next(), 'random sample'))
      const width = 3n * previous - base.nanoseconds
      const delay = base.nanoseconds + (width * sample.numerator) / sample.denominator
      return delay >= maximum.nanoseconds ? maximum : Duration.nanoseconds(delay)
    },
  })
}

/** Permits unlimited recurrences with decorrelated jitter. */
export function decorrelated(base: Duration, options: DecorrelatedOptions): Schedule {
  return jittered(immediate(), decorrelatedJitter(base, options))
}

/** Samples uniformly from zero up to the whole delay. */
export function fullJitter(): Jitter {
  return scaling(0n, 1n, 1n)
}

/** Retains half of the delay and samples the other half uniformly. */
export function equalJitter(): Jitter {
  return scaling(1n, 2n, 2n)
}

/**
 * Varies the delay symmetrically by up to the given proportion of it, from zero
 * to one inclusive. The proportion is read by its shortest decimal
 * representation, so `0.2` samples from exactly 80% up to 120% of the delay.
 */
export function proportionalJitter(proportion: number): Jitter {
  if (typeof proportion !== 'number') {
    throw new TypeError(
      `Expected a jitter proportion as a number, received ${describeType(proportion)}`,
    )
  }
  if (!(proportion >= 0 && proportion <= 1)) {
    throw new RangeError(`Jitter proportion must be from 0 to 1, received ${proportion}`)
  }
  const { numerator, denominator } = decimalValue(proportion)
  return scaling(denominator - numerator, denominator + numerator, denominator)
}

/**
 * Multiplies the delay by a uniform factor from `least / denominator` up to
 * `most / denominator`, in exact integer arithmetic.
 */
function scaling(least: bigint, most: bigint, denominator: bigint): Jitter {
  return Object.freeze({
    vary(delay: Duration, random: RandomSource): Duration {
      const sample = decimalValue(requireSample(random.next(), 'random sample'))
      const factor = least * sample.denominator + (most - least) * sample.numerator
      const floored = (delay.nanoseconds * factor) / (denominator * sample.denominator)
      // Flooring can only cross the lower bound, whose least whole nanosecond is rounded up.
      const lowest = (delay.nanoseconds * least + denominator - 1n) / denominator
      return Duration.nanoseconds(floored > lowest ? floored : lowest)
    },
  })
}

/** Rejects other values at definition, notably a factory that was never called. */
function requireJitter(value: unknown): void {
  if (typeof value !== 'object' || value === null || !('vary' in value)) {
    throw new TypeError(`Expected a Jitter, received ${describeType(value)}`)
  }
}
