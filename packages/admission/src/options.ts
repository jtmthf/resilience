import type { QueueBoundOptions } from './bounds.js'
import type { DiscardHandler } from './discards.js'
import type { QueueEventHandler } from './events.js'
import type { QueueOrder } from './order.js'
import type { OverflowStrategy } from './overflow.js'
import type { SuppliedTime } from './supplied-time.js'
import type { QueueWatermarks } from './watermarks.js'

export interface QueueOptions<T> extends QueueBoundOptions {
  /**
   * Which value leaves next. By default, they leave in the order they arrived.
   * Producers and consumers are served in the order they arrived either way.
   */
  readonly order?: QueueOrder<T> | undefined
  /**
   * Measures every limit and how long values wait for `order.ageByOneEvery`. For `order.schedule`,
   * the `maxWait` of a call and the limits of an `item`, it also has to start timers. The host's
   * time by default.
   */
  readonly time?: SuppliedTime | undefined
  /** What to do with a value that would have to wait for space. Producers wait by default. */
  readonly overflow?: OverflowStrategy<T> | undefined
  /**
   * When to ask producers to pause and resume, which `whenReady()` and `onEvent` tell them. Nothing
   * is refused because of it. Set `high` below the capacity to leave space for what is on its way.
   */
  readonly watermarks?: QueueWatermarks | undefined
  /**
   * What a value counts towards `capacity.weight` and `watermarks.weight`, a positive safe integer.
   * Called once per enqueue, before the queue decides anything. If it throws,
   * so does the enqueue. Every value weighs 1 by default.
   */
  readonly weight?: ((value: T) => number) | undefined
  /**
   * Receives each transition synchronously, after it took effect. Failures are
   * ignored. The queue creates no events without it.
   */
  readonly onEvent?: QueueEventHandler | undefined
  /**
   * Receives each discarded value once and owns it from then on, for example to
   * save it or release its resources. Without it, discarded values are dropped.
   *
   * It runs once the queue has finished the change that discarded the value. If
   * it throws or returns a promise that rejects, `onEvent` receives a
   * `discard.failed` event and nothing else is affected.
   */
  readonly onDiscard?: DiscardHandler<T> | undefined
}

/** @throws {TypeError} if a callback is not a function. */
export function checkCallbacks<T>({ weight, onEvent, onDiscard }: QueueOptions<T>): void {
  for (const [name, callback] of Object.entries({ weight, onEvent, onDiscard })) {
    if (callback !== undefined && typeof callback !== 'function') {
      throw new TypeError(`Expected ${name} to be a function`)
    }
  }
}
