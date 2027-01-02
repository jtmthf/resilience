import type { WaitOptions } from '@resiliencejs/sync'
import { checkInteger } from '@resiliencejs/sync/internal'
import type { DurationInput } from '@resiliencejs/time'
import type { GateEventHandler } from './gate-events.js'
import type { SuppliedTime } from './supplied-time.js'

/** The most that waits for a gate at once, by number of requests, total weight or both. */
export type MaxWaiting =
  | {
      /** The number of requests. A safe integer, zero or more. */
      readonly count: number
      /** The weight of all those requests together. A safe integer, zero or more. */
      readonly weight?: number | undefined
    }
  | { readonly count?: undefined; readonly weight: number }

export interface GateOptions {
  /** The most weight that is admitted at once, a positive safe integer. Requests weigh 1 by default. */
  readonly concurrency: number
  /**
   * Refuses further requests as `queue-full`. If either limit is zero, nobody waits and requests that do
   * not fit are refused for `capacity`. Without it, any number can wait, so set it where
   * requests arrive faster than they can be served.
   */
  readonly maxWaiting?: MaxWaiting | undefined
  /** Measures the `maxWait` of each request. The host's time by default. */
  readonly time?: SuppliedTime | undefined
  /**
   * Receives each transition synchronously, after it took effect. Failures are
   * ignored. The gate creates no events without it.
   */
  readonly onEvent?: GateEventHandler | undefined
}

/** How much to ask for. */
export interface TryAcquireOptions {
  /** A positive safe integer. Defaults to 1. */
  readonly weight?: number | undefined
}

/** How much to ask for and what can end the wait for it. The earliest applies. */
export interface AdmissionOptions extends TryAcquireOptions, WaitOptions {
  /**
   * The longest to wait, counted from the call by the `time` of the gate. The request is then
   * refused as `wait-expired`. Zero admits it at once or not at all. Interruptions, such as the
   * deadline of the `scope`, come first if they are as early.
   */
  readonly maxWait?: DurationInput | undefined
}

export interface WaitingLimits {
  readonly count: number
  readonly weight: number
}

const max = Number.MAX_SAFE_INTEGER

/** @throws {TypeError | RangeError} if a limit is invalid or there is none. */
export function waitingLimitsOf(limits: MaxWaiting | undefined): WaitingLimits {
  if (limits === undefined) return { count: Infinity, weight: Infinity }
  // The type rules out limits without either, but callers without types can pass them.
  const {
    count,
    weight,
  }: { readonly count?: number | undefined; readonly weight?: number | undefined } = limits
  if (count === undefined && weight === undefined) {
    throw new TypeError('Expected maxWaiting to limit the count, the weight or both')
  }
  if (count !== undefined) checkInteger(count, { name: 'Waiting count', min: 0, max })
  if (weight !== undefined) checkInteger(weight, { name: 'Waiting weight', min: 0, max })
  // Nobody can wait if either is zero, so the other has no effect.
  return count === 0 || weight === 0
    ? { count: 0, weight: 0 }
    : { count: count ?? Infinity, weight: weight ?? Infinity }
}

/** @throws {TypeError | RangeError} if the weight is not a positive safe integer. The gate refuses one that is too heavy. */
export function weightOf(options: TryAcquireOptions | undefined): number {
  const weight = options?.weight
  if (weight === undefined) return 1
  checkInteger(weight, { name: 'Weight', min: 1, max })
  return weight
}
