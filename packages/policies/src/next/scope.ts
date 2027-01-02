import { createSubscriber } from '@resiliencejs/subscription'
import type { Call } from './call.js'
import type { NativeSignal } from './host-types.js'

const onExternalAbort = /* @__PURE__ */ createSubscriber<() => void>((handlers) => {
  for (const handle of handlers) handle()
})

/** How many more times everything inside one entry into a retry can run the work, in total. */
export interface Allowance {
  left: number
}

/** Why a retry has yet to succeed. */
export interface Failure {
  readonly error: unknown
  /** Counts up within a call. */
  readonly order: number
}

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
  #isDetached = false
  #onDetached: (() => void) | undefined
  /** A time limit for the result, which ends with it. */
  countdown: { stop(): void } | undefined
  /** That of the nearest retry outside. Without one, nothing counts. */
  allowance: Allowance | undefined
  /** That of the latest failed try, while a retry in this scope goes on. */
  failure: Failure | undefined

  constructor(call: Call<T>, parent?: Scope<T>) {
    this.call = call
    this.#parent = parent
    this.allowance = parent?.allowance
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
    if (this.#isDetached || this.#cancellation) return false
    return this.#stopFollowing !== undefined || this.#parent?.isCancellable === true
  }

  /** Whether the work can still run again. A cancelled scope would not start it. */
  get isRepeatable(): boolean {
    return this.#cancellation === undefined && !this.call.retryPrevented
  }

  /** What a timeout of this scope would interrupt: the latest failure of the outermost retry. */
  get latestFailure(): Failure | undefined {
    if (this.failure || !this.#branches) return this.failure
    let latest: Failure | undefined
    for (const { latestFailure } of this.#branches) {
      if (latestFailure && latestFailure.order > (latest?.order ?? 0)) latest = latestFailure
    }
    return latest
  }

  /** Takes one run from the allowance, and returns whether that was possible. */
  takeRetry(allowance: Allowance | undefined = this.allowance): boolean {
    if (!this.isRepeatable) return false
    if (allowance === undefined) return true
    if (allowance.left === 0) return false
    allowance.left -= 1
    return true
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
    const cancelled: Scope<T>[] = []
    this.#record({ reason }, cancelled)
    // Listeners run only now, when none of the branches can start anything more.
    for (const scope of cancelled.reverse()) scope.#notify(reason)
  }

  #record(cancellation: { readonly reason: unknown }, cancelled: Scope<T>[]): void {
    this.#cancellation = cancellation
    cancelled.push(this)
    if (this.#branches) for (const branch of this.#branches) branch.#record(cancellation, cancelled)
    this.detach()
  }

  #notify(reason: unknown): void {
    this.countdown?.stop()
    this.#onCancel?.(reason)
    this.#controller?.abort(reason)
  }

  /** Call once nothing in the scope can be cancelled, so that a longer-lived one forgets it. */
  detach(): void {
    this.#isDetached = true
    this.#stopFollowing?.()
    if (this.#parent !== undefined) this.#parent.#branches?.delete(this)
    this.#onDetached?.()
  }

  /** Resolves once the scope is detached, which cancelling it also does. */
  get detached(): Promise<void> {
    if (this.#isDetached || this.#cancellation) return Promise.resolve()
    const { promise, resolve } = Promise.withResolvers<void>()
    this.#onDetached = resolve
    return promise
  }
}
