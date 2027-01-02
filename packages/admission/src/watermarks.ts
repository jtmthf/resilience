import { checkInteger } from '@resiliencejs/sync/internal'
import type { QueueBounds } from './bounds.js'

/** Two levels of the same measure. Intake pauses at `high` and resumes at `low`. */
export interface Watermarks {
  /** Intake pauses once the queue holds this much. A safe integer from 1 up to the capacity. */
  readonly high: number
  /** Intake resumes once the queue holds no more than this. A safe integer from zero, below `high`. */
  readonly low: number
}

/** With both, intake pauses when either level is high and resumes once both are low. */
export type QueueWatermarks =
  | {
      /** By the number of values. */
      readonly count: Watermarks
      /** By the weight of all values together. */
      readonly weight?: Watermarks | undefined
    }
  | { readonly count?: undefined; readonly weight: Watermarks }

export interface MarkOptions {
  readonly watermarks?: QueueWatermarks | undefined
  /** Values weigh 1 without it. */
  readonly weight?: unknown
}

export interface Levels {
  readonly count: number
  readonly weight: number
}

function checkMarks(
  marks: Watermarks | undefined,
  { name, max }: { readonly name: string; readonly max: number },
): Watermarks | undefined {
  if (marks === undefined) return undefined
  const { high, low } = marks
  checkInteger(high, {
    name: `The high ${name} watermark`,
    min: 1,
    max: Math.min(max, Number.MAX_SAFE_INTEGER),
  })
  checkInteger(low, { name: `The low ${name} watermark`, min: 0, max: high - 1 })
  return { high, low }
}

/** The watermarks of one queue. */
export class IntakeMarks {
  readonly #count: Watermarks | undefined
  readonly #weight: Watermarks | undefined

  /** @throws {TypeError | RangeError} if a mark is invalid or missing, or could never be reached. */
  constructor({ watermarks, weight: weigh }: MarkOptions, bounds: QueueBounds) {
    const { count, weight } = watermarks ?? {}
    if (bounds.count === 0) {
      throw new TypeError('watermarks have no effect on a queue that holds no values')
    }
    // Each value weighs at least 1, and exactly that if the queue does not weigh them.
    const mostValues = Math.min(bounds.count, bounds.weight)
    this.#count = checkMarks(count, { name: 'count', max: mostValues })
    this.#weight = checkMarks(weight, {
      name: 'weight',
      max: weigh === undefined ? mostValues : bounds.weight,
    })
    if (this.#count === undefined && this.#weight === undefined) {
      throw new TypeError('Expected watermarks for the count, the weight or both')
    }
  }

  /** Whether intake pauses at these levels. In between the marks, it stays as it was. */
  isPaused({ count, weight }: Levels, wasPaused: boolean): boolean {
    // Once paused, a level counts as high until it is down to the low mark.
    return wasPaused
      ? count > (this.#count?.low ?? Infinity) || weight > (this.#weight?.low ?? Infinity)
      : count >= (this.#count?.high ?? Infinity) || weight >= (this.#weight?.high ?? Infinity)
  }
}
