import { createCancellationScope, type CancellationScope } from '@resiliencejs/cancellation'
import { whenCancelled } from '@resiliencejs/cancellation/internal'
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

/**
 * One pending wait. It ends once, through its primitive or an interruption.
 *
 * Catching up and releasing can run abort listeners, which can interrupt other
 * waits or use the primitive again. A primitive that ends several waits
 * together therefore catches all of them up before it changes its own state,
 * ends them all, and only then releases them.
 */
export class Waiter {
  readonly promise: Promise<void>
  readonly #resolve: () => void
  readonly #reject: (reason: unknown) => void
  readonly #onInterrupted: () => void
  /** A child scope, so that the earliest of the signal, the scope and its deadline wins. */
  #interruption: CancellationScope | undefined
  #ended = false

  constructor(options: WaitOptions | undefined, onInterrupted: () => void) {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    this.promise = promise
    this.#resolve = resolve
    this.#reject = reject
    this.#onInterrupted = onInterrupted
    if (options?.signal !== undefined || options?.scope !== undefined) this.#follow(options)
  }

  /** Whether the wait is over, including one interrupted as it started. */
  get ended(): boolean {
    return this.#ended
  }

  /** Applies a late interruption and reports whether the wait has ended. */
  catchUp(): boolean {
    // Reading the cancellation enforces an overdue deadline.
    // Enforcing the deadline can run listeners that end this wait another way.
    if (this.#ended) return true
    return this.#interruption?.cancellation !== undefined || this.ended
  }

  resolve(): void {
    if (this.#ended) return
    this.#ended = true
    this.#resolve()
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
      // Disposal reads the clock of an inherited deadline. The wait is already over, so a
      // failure must not make the primitive's change look undone or stop it releasing other
      // waiters. A scope whose clock failed here stays attached until its parent or signal ends.
    }
  }

  #follow({ signal, scope: parent }: WaitOptions): void {
    try {
      const scope = createCancellationScope({ parent, signal })
      this.#interruption = scope
      if (!whenCancelled(scope, () => this.#interrupt(scope))) this.#interrupt(scope)
    } catch (error) {
      this.#ended = true
      // The parent can expire and be disposed by its listeners while this scope is created.
      const cancellation = parent?.cancellation
      this.#reject(cancellation === undefined ? error : cancellation.reason)
    }
  }

  #interrupt(scope: CancellationScope): void {
    if (this.#ended) return
    this.#ended = true
    this.#onInterrupted()
    this.#reject(scope.cancellation?.reason)
  }
}
