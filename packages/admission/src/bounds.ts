import { checkInteger } from '@resiliencejs/sync/internal'

/**
 * The most that a queue holds. Its `overflow` strategy handles a value that would
 * exceed either limit. A `count` of zero makes producers hand values straight to consumers.
 */
export type QueueCapacity =
  | {
      /** The number of values. A safe integer, zero or more. */
      readonly count: number
      /** The weight of all values together. A positive safe integer. Invalid if `count` is zero. */
      readonly weight?: number | undefined
    }
  | { readonly count?: undefined; readonly weight: number }

/** How many callers can wait at once. Any more are refused with a `WaiterLimitError`. */
export interface QueueWaiters {
  /**
   * Producers waiting for space or, if the queue holds nothing, for a consumer.
   * Each holds on to one value. Zero makes `enqueue()` fail instead of waiting.
   * Defaults to `capacity.count` and is required if that is zero or absent.
   * Invalid without a capacity or with an `overflow` strategy other than waiting
   * or a function, because nobody waits then.
   */
  readonly producers?: number | undefined
  /** Consumers and iterators waiting for a value. Not limited by default. */
  readonly consumers?: number | undefined
}

export interface QueueBoundOptions {
  readonly capacity?: QueueCapacity | undefined
  readonly waiters?: QueueWaiters | undefined
}

/** Every limit of a queue, or `Infinity` where it has none. */
export interface QueueBounds {
  readonly count: number
  readonly weight: number
  readonly producers: number
  readonly consumers: number
}

/** The limit, or undefined if the option is absent. */
function limitOf(
  value: number | undefined,
  range: { readonly name: string; readonly min: number },
): number | undefined {
  if (value !== undefined) checkInteger(value, { ...range, max: Number.MAX_SAFE_INTEGER })
  return value
}

function producerLimitOf({ capacity, waiters }: QueueBoundOptions, canWait: boolean): number {
  const producers = limitOf(waiters?.producers, { name: 'Waiting producers', min: 0 })
  if (capacity === undefined) {
    if (producers === undefined) return 0
    throw new TypeError('waiters.producers has no effect without a capacity')
  }
  if (!canWait) {
    if (producers === undefined) return 0
    throw new TypeError(
      'waiters.producers has no effect with an overflow strategy that never waits',
    )
  }
  if (producers !== undefined) return producers
  if (capacity.count === undefined) {
    throw new TypeError('A capacity that limits only the weight requires waiters.producers')
  }
  if (capacity.count === 0) {
    throw new TypeError('A capacity of zero requires waiters.producers')
  }
  return capacity.count
}

/**
 * `canWait` tells whether the overflow strategy lets producers wait.
 *
 * @throws {TypeError | RangeError} if a limit is invalid or missing.
 */
export function boundsOf(options: QueueBoundOptions, canWait: boolean): QueueBounds {
  const { capacity, waiters } = options
  const count = limitOf(capacity?.count, { name: 'Capacity count', min: 0 })
  const weight = limitOf(capacity?.weight, { name: 'Capacity weight', min: 1 })
  if (capacity !== undefined && count === undefined && weight === undefined) {
    throw new TypeError('Expected capacity to limit the count, the weight or both')
  }
  if (count === 0 && weight !== undefined) {
    throw new TypeError('capacity.weight has no effect on a queue that holds no values')
  }
  const consumers = limitOf(waiters?.consumers, { name: 'Waiting consumers', min: 0 })
  return {
    count: count ?? Infinity,
    weight: weight ?? Infinity,
    producers: producerLimitOf(options, canWait),
    consumers: consumers ?? Infinity,
  }
}

/** @throws {RangeError} if the weight of a value is invalid or could never fit. */
export function checkedWeight(weight: number, bounds: QueueBounds): number {
  const max = Math.min(bounds.weight, Number.MAX_SAFE_INTEGER)
  checkInteger(weight, { name: 'Weight', min: 1, max })
  return weight
}
