import { createCancellationScope, type CancellationScope } from '@resiliencejs/cancellation'
import { whenCancelled } from '@resiliencejs/cancellation/internal'
import type { Clock, Deadline, Timer } from '@resiliencejs/time'
import type { NativeSignal } from './host-types.js'

/**
 * What can interrupt a wait. The first interruption rejects the wait with its
 * original reason, such as the `DeadlineExceededError` of a scope whose
 * deadline expired. If both have already been cancelled when the wait starts,
 * the scope's reason is used.
 */
export interface WaitOptions {
  /** Interrupts the wait when it aborts. */
  readonly signal?: NativeSignal | undefined
  /** Interrupts the wait when it is cancelled or disposed, or its deadline expires. */
  readonly scope?: CancellationScope | undefined
}

/** A limit of one wait alone, which ends it in a way of its own. */
export interface WaitLimit<T = never> {
  /** On the timeline of the scope's deadline, if that has one. Of equal deadlines, the scope's comes first. */
  readonly deadline: Deadline
  readonly time: Pick<Clock, 'monotonicNow'> & Timer
  /**
   * Returns what the wait fulfills with, or throws the reason to reject it with. Called once, and
   * only if the limit is what ended the wait.
   */
  expire(): T
}

/** What can end a wait that its primitive has not ended. */
export interface LimitedWaitOptions<T = never> extends WaitOptions {
  readonly limit?: WaitLimit<T> | undefined
}

/**
 * The interruption that already applies to a wait that has yet to start. Check
 * it before the primitive's own state, because reading a scope can run abort
 * listeners that change that state.
 *
 * @throws {TypeError} if either source is invalid, so that a mistake does not
 * go unnoticed while the primitive lets every wait through.
 */
export function interruptionOf(
  options: WaitOptions | undefined,
): { readonly reason: unknown } | undefined {
  if (options === undefined) return undefined
  const { signal, scope } = options
  if (scope !== undefined && typeof scope.cancel !== 'function') {
    throw new TypeError('Expected a scope created by createCancellationScope()')
  }
  if (signal !== undefined && typeof signal.aborted !== 'boolean') {
    throw new TypeError('Expected signal to be an AbortSignal')
  }
  const cancellation = scope?.cancellation
  if (cancellation !== undefined) return cancellation
  return signal?.aborted === true ? signal : undefined
}

/** The result of a wait that produces no value. */
export const nothing = (): void => {}

/**
 * One pending wait. It ends once, through its primitive or an interruption.
 *
 * Catching up and releasing can run abort listeners, which can interrupt other
 * waits or use the primitive again. A primitive that ends several waits
 * together therefore catches all of them up before it ends any, ends them all,
 * and only then releases them.
 */
export class Waiter<T = void> {
  readonly promise: Promise<T>
  readonly #resolve: (value: T | PromiseLike<T>) => void
  readonly #reject: (reason: unknown) => void
  readonly #onInterrupted: (reason: unknown) => void
  /** A child scope, so that the earliest of the signal, the scope, its deadline and the limit wins. */
  #interruption: CancellationScope | undefined
  #limit: WaitLimit<T> | undefined
  #ended = false

  /**
   * `onInterrupted` lets the primitive forget the waiter. Its reason is absent if a limit fulfills
   * the wait. It runs before the
   * constructor returns if the wait is over as it starts.
   */
  constructor(
    options: LimitedWaitOptions<T> | undefined,
    onInterrupted: (reason: unknown) => void,
  ) {
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    this.promise = promise
    this.#resolve = resolve
    this.#reject = reject
    this.#onInterrupted = onInterrupted
    if (options === undefined) return
    const { signal, scope, limit } = options
    if (signal !== undefined || scope !== undefined || limit !== undefined) this.#follow(options)
  }

  /** Whether the wait is over, including one interrupted as it started. */
  get ended(): boolean {
    return this.#ended
  }

  /**
   * Applies a late interruption and reports whether the wait has ended. A clock
   * that fails while checking the deadline ends the wait with its error.
   */
  catchUp(): boolean {
    if (this.#ended) return true
    const scope = this.#interruption
    try {
      // Reading the cancellation enforces an overdue deadline, which can run
      // listeners that end this wait another way.
      if (scope?.cancellation !== undefined) this.#interrupt(scope)
    } catch (error) {
      if (!this.ended) this.#withdraw(error)
      this.release()
    }
    return this.ended
  }

  /** Ends the wait and then produces its result, so that producing it cannot interrupt the wait. */
  resolve(produce: () => T | PromiseLike<T>): void {
    if (this.#ended) return
    this.#ended = true
    this.#resolve(produce())
  }

  reject(reason: unknown): void {
    if (this.#ended) return
    this.#ended = true
    this.#reject(reason)
  }

  /** Stops following the signal and scope once the primitive has ended the wait. */
  release(): void {
    try {
      this.#interruption?.dispose()
    } catch {
      // The clock behind the deadline failed. The wait has already ended, so nobody is left to tell.
      // The scope stays attached until its parent or signal ends.
    }
  }

  #follow({ signal, scope: parent, limit }: LimitedWaitOptions<T>): void {
    this.#limit = limit
    try {
      const scope = createCancellationScope({
        parent,
        signal,
        deadline: limit?.deadline,
        time: limit?.time,
      })
      this.#interruption = scope
      if (!whenCancelled(scope, () => this.#interrupt(scope))) this.#interrupt(scope)
    } catch (error) {
      // The parent can expire and be disposed by its listeners while this scope is created.
      const cancellation = parent?.cancellation
      this.#withdraw(cancellation === undefined ? error : cancellation.reason)
    }
  }

  #interrupt(scope: CancellationScope): void {
    // Releasing the waiter also cancels its scope. Reading the reason would then create an unused error.
    if (this.#ended) return
    const cancellation = scope.cancellation
    const limit = this.#limit
    // The scope has the deadline of the limit only if no inherited one is as early.
    if (
      limit !== undefined &&
      cancellation?.source === 'deadline' &&
      scope.deadline === limit.deadline
    ) {
      this.#expire(limit)
    } else {
      this.#withdraw(cancellation?.reason)
    }
  }

  #expire(limit: WaitLimit<T>): void {
    let result: T
    try {
      result = limit.expire()
    } catch (reason) {
      this.#withdraw(reason)
      return
    }
    this.#ended = true
    this.#onInterrupted(undefined)
    this.#resolve(result)
  }

  #withdraw(reason: unknown): void {
    this.#ended = true
    this.#onInterrupted(reason)
    this.#reject(reason)
  }
}
