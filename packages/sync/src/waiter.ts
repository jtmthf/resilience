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
 */
export function interruptionOf(
  options: WaitOptions | undefined,
): { readonly reason: unknown } | undefined {
  const cancellation = options?.scope?.cancellation
  if (cancellation !== undefined) return cancellation
  return options?.signal?.aborted === true ? options.signal : undefined
}

/**
 * One pending wait. It ends once, through its primitive or an interruption,
 * and stops following the signal and scope at that moment.
 */
export class Waiter {
  readonly promise: Promise<void>
  readonly #resolve: () => void
  readonly #reject: (reason: unknown) => void
  readonly #onInterrupted: (waiter: Waiter) => void
  /** A child scope, so that the earliest of the signal, the scope and its deadline wins. */
  #interruption: CancellationScope | undefined
  #ended = false

  constructor(options: WaitOptions | undefined, onInterrupted: (waiter: Waiter) => void) {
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

  resolve(): void {
    if (this.#end()) this.#resolve()
  }

  reject(reason: unknown): void {
    if (this.#end()) this.#reject(reason)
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
    this.#onInterrupted(this)
    this.#reject(scope.cancellation?.reason)
  }

  /** Whether the primitive ends the wait, rather than an earlier interruption. */
  #end(): boolean {
    // Reading the cancellation applies one whose notification is late, which ends the wait.
    if (this.#interruption?.cancellation !== undefined || this.#ended) return false
    this.#ended = true
    this.#interruption?.dispose()
    return true
  }
}
