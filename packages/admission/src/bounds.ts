import { checkInteger } from '@resiliencejs/sync/internal'

/** The most that a queue holds. It refuses or delays a value that would exceed either limit. */
export type QueueCapacity =
  | {
      /** The number of values. A positive safe integer. */
      readonly count: number
      /** The weight of all values together. A positive safe integer. */
      readonly weight?: number | undefined
    }
  | { readonly count?: undefined; readonly weight: number }

/** How many callers can wait at once. Any more are refused with a `WaiterLimitError`. */
export interface QueueWaiters {
  /**
   * Producers waiting for space, each holding on to one value. Zero makes
   * `enqueue()` fail instead of waiting. Defaults to `capacity.count` and is
   * required if only the weight is limited. Invalid without a capacity, because
   * nobody waits then.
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

function producerLimitOf({ capacity, waiters }: QueueBoundOptions): number {
  const producers = limitOf(waiters?.producers, { name: 'Waiting producers', min: 0 })
  if (capacity === undefined) {
    if (producers === undefined) return 0
    throw new TypeError('waiters.producers has no effect without a capacity')
  }
  const limit = producers ?? capacity.count
  if (limit !== undefined) return limit
  throw new TypeError('A capacity that limits only the weight requires waiters.producers')
}

/** @throws {TypeError | RangeError} if a limit is invalid or missing. */
export function boundsOf(options: QueueBoundOptions): QueueBounds {
  const { capacity, waiters } = options
  const count = limitOf(capacity?.count, { name: 'Capacity count', min: 1 })
  const weight = limitOf(capacity?.weight, { name: 'Capacity weight', min: 1 })
  if (capacity !== undefined && count === undefined && weight === undefined) {
    throw new TypeError('Expected capacity to limit the count, the weight or both')
  }
  const consumers = limitOf(waiters?.consumers, { name: 'Waiting consumers', min: 0 })
  return {
    count: count ?? Infinity,
    weight: weight ?? Infinity,
    producers: producerLimitOf(options),
    consumers: consumers ?? Infinity,
  }
}
