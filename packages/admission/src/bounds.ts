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
   * required if only the weight is limited. A queue without a capacity has none.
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

/** @throws {TypeError | RangeError} if a limit is invalid or missing. */
export function boundsOf({ capacity, waiters }: QueueBoundOptions): QueueBounds {
  const count = limitOf(capacity?.count, { name: 'Capacity count', min: 1 })
  const weight = limitOf(capacity?.weight, { name: 'Capacity weight', min: 1 })
  if (capacity !== undefined && count === undefined && weight === undefined) {
    throw new TypeError('Expected capacity to limit the count, the weight or both')
  }
  // Nobody waits for space in a queue without a capacity.
  const producers =
    limitOf(waiters?.producers, { name: 'Waiting producers', min: 0 }) ??
    (capacity === undefined ? 0 : count)
  if (producers === undefined) {
    throw new TypeError('A capacity that limits only the weight requires waiters.producers')
  }
  return {
    count: count ?? Infinity,
    weight: weight ?? Infinity,
    producers,
    consumers: limitOf(waiters?.consumers, { name: 'Waiting consumers', min: 0 }) ?? Infinity,
  }
}
