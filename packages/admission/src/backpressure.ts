import type { QueueBounds } from './bounds.js'
import type { Diagnostics } from './diagnostics.js'
import type { ItemBuffer } from './item-buffer.js'
import type { QueueOptions } from './options.js'
import type { ReadinessWait, Waits } from './waits.js'
import { IntakeMarks } from './watermarks.js'

const nothing = (): void => {}

interface BackpressureParts<T> {
  readonly bounds: QueueBounds
  readonly buffer: ItemBuffer<T>
  readonly waits: Waits<T>
  readonly diagnostics: Diagnostics
  readonly closed: boolean
}

/** Tells producers whether one queue is ready for more values. Nobody has a claim to the space then. */
export class Backpressure<T> {
  readonly #parts: BackpressureParts<T>
  readonly #marks: IntakeMarks | undefined
  /** Whether intake is paused, as last reported. The levels between the marks leave it so. */
  #reported = false
  /** At most the weight of any waiting caller, so that a look at it can replace one at all of them. */
  #lightest = Infinity

  /** @throws {TypeError | RangeError} if the watermarks are invalid. */
  constructor(parts: BackpressureParts<T>, { watermarks, weight }: QueueOptions<T>) {
    this.#parts = parts
    this.#marks =
      watermarks &&
      new IntakeMarks(watermarks, { bounds: parts.bounds, weighed: weight !== undefined })
  }

  /**
   * Whether intake is paused, including what has yet to be reported. Code that runs during a
   * delivery can then stop in time. A queue that refuses every value leaves it as last reported.
   */
  get paused(): boolean {
    const marks = this.#marks
    if (marks === undefined || this.#refusing) return this.#reported
    return marks.isPaused(this.#parts.buffer, this.#reported)
  }

  /** Whether the queue is closed or its scheduler failed, so that no producer can go on. */
  get #refusing(): boolean {
    return this.#parts.closed || this.#parts.buffer.failure !== undefined
  }

  /** Whether taking a value from the queue, or a producer that stops waiting, could be news to anyone. */
  get attentive(): boolean {
    return this.#reported || this.#parts.waits.readiness.first !== undefined
  }

  /** Whether an open queue has space for a value of this weight, evicting none, and intake is not paused. */
  isReady(weight: number): boolean {
    const { bounds, buffer, waits } = this.#parts
    if (waits.producers.first !== undefined) return false
    if (bounds.count === 0) return waits.consumers.first !== undefined
    return buffer.fits(weight) && !this.paused
  }

  join(wait: ReadinessWait): void {
    this.#parts.waits.readiness.push(wait)
    this.#lightest = Math.min(this.#lightest, wait.weight)
  }

  /**
   * Reports whether intake pauses, and tells the callers that an open queue is ready for. This is the
   * last step of a delivery, so that it goes by what the others leave. Returns false if nothing ran
   * that could use the queue.
   */
  advance(): boolean {
    const { diagnostics, waits } = this.#parts
    if (this.#refusing) return false
    if (this.paused !== this.#reported) {
      this.#reported = !this.#reported
      diagnostics.publish(this.#reported ? 'intake.paused' : 'intake.resumed')
      return true
    }
    if (waits.readiness.first === undefined || !this.isReady(this.#lightest)) return false
    let looked = false
    let lightest = Infinity
    for (const wait of waits.readiness.toArray()) {
      const { waiter, weight } = wait
      if (waiter.ended) continue
      if (this.isReady(weight)) {
        looked = true
        // Catching up can run listeners, so the queue may not be ready afterwards.
        if (waiter.catchUp()) continue
        if (this.isReady(weight)) {
          waits.delete(wait)
          waiter.resolve(nothing)
          diagnostics.publish('readiness.reached')
          waiter.release()
          continue
        }
      }
      lightest = Math.min(lightest, weight)
    }
    // After a look that ran other code, callers can wait that are not in the list. The next one sees them.
    if (!looked) this.#lightest = lightest
    return looked
  }
}
