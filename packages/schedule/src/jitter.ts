import { decimalValue } from '@resiliencejs/decimal'
import { Duration, type DurationInput } from '@resiliencejs/time'
import { requireBackoffBounds } from './backoff.js'
import { describeType } from './describe-type.js'
import { immediate } from './fixed.js'
import type { Jitter, JitterContext } from './jitter-contract.js'
import { normalizeDuration, requireDuration } from './require-duration.js'
import { requireSample } from './require-sample.js'
import { jittered, type Schedule } from './schedule.js'

export interface DecorrelatedOptions {
  /** Cap applied after sampling, at least as long as the base. */
  readonly maximum: DurationInput
}

/** Replaces each permitted delay with a sample based on this driver's previous output. */
export function decorrelatedJitter(base: DurationInput, options: DecorrelatedOptions): Jitter {
  const from = normalizeDuration(base)
  const limit = normalizeDuration(options.maximum)
  requireBackoffBounds({ initial: from, maximum: limit })
  return Object.freeze({
    vary({ random, previousDelay = from }: JitterContext): Duration {
      const previous = requireDuration(previousDelay).nanoseconds
      if (previous < from.nanoseconds || previous > limit.nanoseconds) {
        throw new RangeError('Previous delay must be between the base and maximum')
      }
      const sample = decimalValue(requireSample(random.next(), 'random sample'))
      const width = 3n * previous - from.nanoseconds
      const delay = from.nanoseconds + (width * sample.numerator) / sample.denominator
      return delay >= limit.nanoseconds ? limit : Duration.nanoseconds(delay)
    },
  })
}

/** Permits unlimited recurrences with decorrelated jitter. */
export function decorrelated(base: DurationInput, options: DecorrelatedOptions): Schedule {
  return jittered(immediate(), decorrelatedJitter(base, options))
}

/** Samples uniformly from zero up to the whole delay. */
export function fullJitter(): Jitter {
  return scaling({ least: 0n, most: 1n, denominator: 1n })
}

/** Retains half of the delay and samples the other half uniformly. */
export function equalJitter(): Jitter {
  return scaling({ least: 1n, most: 2n, denominator: 2n })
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
  return scaling({ least: denominator - numerator, most: denominator + numerator, denominator })
}

/**
 * Multiplies the delay by a uniform factor from `least / denominator` up to
 * `most / denominator`, in exact integer arithmetic.
 */
function scaling({
  least,
  most,
  denominator,
}: {
  least: bigint
  most: bigint
  denominator: bigint
}): Jitter {
  return Object.freeze({
    vary({ delay, random }: JitterContext): Duration {
      const sample = decimalValue(requireSample(random.next(), 'random sample'))
      const factor = least * sample.denominator + (most - least) * sample.numerator
      const floored = (delay.nanoseconds * factor) / (denominator * sample.denominator)
      // Flooring can only cross the lower bound, whose least whole nanosecond is rounded up.
      const lowest = (delay.nanoseconds * least + denominator - 1n) / denominator
      return Duration.nanoseconds(floored > lowest ? floored : lowest)
    },
  })
}
