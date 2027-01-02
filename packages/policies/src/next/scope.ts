import { createSubscriber } from '@resiliencejs/subscription'
import type { Call } from './call.js'
import type { NativeSignal } from './host-types.js'

const onExternalAbort = /* @__PURE__ */ createSubscriber<() => void>((handlers) => {
  for (const handle of handlers) handle()
})

/**
 * A part of a call that is told to stop as one. Nobody can cancel a scope without a parent, so its
 * branches have nothing to follow.
 */
export class Scope<T> {
  readonly call: Call<T>
  readonly #parent: Scope<T> | undefined
  #branches: Set<Scope<T>> | undefined
  #stopFollowing: (() => void) | undefined
  /** Created when something first reads the signal, which much work never does. */
  #controller: AbortController | undefined
  #cancellation: { readonly reason: unknown } | undefined
  #onCancel: ((reason: unknown) => void) | undefined

  constructor(call: Call<T>, parent?: Scope<T>) {
    this.call = call
    this.#parent = parent
    if (parent === undefined) return
    this.#cancellation = parent.#cancellation
    if (this.isAttached) parent.#adopt(this)
  }

  #adopt(branch: Scope<T>): void {
    this.#branches ??= new Set()
    this.#branches.add(branch)
  }

  /** A part of this scope that can also be cancelled on its own. */
  branch(): Scope<T> {
    return new Scope(this.call, this)
  }

  get cancellation(): { readonly reason: unknown } | undefined {
    return this.#cancellation
  }

  get signal(): NativeSignal {
    if (this.#controller === undefined) {
      this.#controller = new AbortController()
      if (this.#cancellation) this.#controller.abort(this.#cancellation.reason)
    }
    return this.#controller.signal
  }

  /** Whether anything can ever cancel this scope. */
  get isCancellable(): boolean {
    return this.#parent !== undefined
  }

  /** Whether something outside this scope can still cancel it. */
  get isAttached(): boolean {
    if (this.#cancellation) return false
    return this.#stopFollowing !== undefined || this.#parent?.isCancellable === true
  }

  /** Calls back once if the scope is cancelled from now on, before its signal aborts. */
  onCancel(listener: (reason: unknown) => void): void {
    this.#onCancel = listener
  }

  /** Cancels the scope when the signal of the application aborts. */
  follow(signal: NativeSignal): void {
    if (signal.aborted) this.cancel(signal.reason)
    else this.#stopFollowing = onExternalAbort(signal, () => this.cancel(signal.reason))
  }

  /** Cancels this scope and its branches. Only the first reason counts. */
  cancel(reason: unknown): void {
    if (this.#cancellation) return
    this.#cancellation = { reason }
    this.detach()
    this.#onCancel?.(reason)
    if (this.#branches) for (const branch of this.#branches) branch.cancel(reason)
    this.#controller?.abort(reason)
  }

  /** Call once nothing in the scope runs, so that a longer-lived parent or signal forgets it. */
  detach(): void {
    this.#stopFollowing?.()
    if (this.#parent !== undefined) this.#parent.#branches?.delete(this)
  }
}
