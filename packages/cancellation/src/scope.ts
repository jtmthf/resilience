import { CancellationError, ScopeDisposedError } from './errors.js'
import { onExternalAbort } from './external-subscription.js'
import type { DisposalHook, NativeSignal } from './host-types.js'

export interface CancellationScopeOptions {
  /** Attaches the scope to a parent, whose cancellation and disposal reach it. */
  readonly parent?: CancellationScope | undefined
  /** An external signal that also cancels the scope. */
  readonly signal?: NativeSignal | undefined
}

/**
 * The lifetime within which work shares a cancellation request. Pass `signal`
 * to the work it should stop. Cancellation is cooperative and irreversible,
 * and its first reason stands.
 *
 * Cancellation and disposal reach attached descendants, never ancestors or
 * siblings. Neither waits for work to stop.
 */
export interface CancellationScope extends DisposalHook {
  /**
   * Aborts with the first reason from the parent, the external signal or this
   * scope, after the signals of attached descendants. Reading this property is
   * always current. A signal saved earlier can lag inside a listener on the
   * external signal or on another branch, but catches up before the call that
   * requested cancellation returns.
   */
  readonly signal: NativeSignal
  /**
   * Requests that this scope's work stop. Without a reason, or with undefined,
   * the reason is a {@link CancellationError}. Later requests have no effect.
   */
  cancel(reason?: unknown): void
  /**
   * Ends the scope and its attached descendants, so none can be a parent again.
   * Cancels any still active with a {@link ScopeDisposedError}. Repeated calls
   * have no effect.
   */
  dispose(): void
}

interface Outcome {
  readonly reason: unknown
}

/**
 * Cancellation first records an outcome throughout the subtree, then aborts
 * the native signals from the leaves up. Listeners run only in the second
 * step, so nothing they do can replace a recorded reason.
 */
class Scope implements CancellationScope {
  readonly #controller = new AbortController()
  readonly #parent: Scope | undefined
  readonly #external: AbortSignal | undefined
  /** The nearest scope with an external signal, starting from this one. */
  readonly #follower: Scope | undefined
  readonly #children = new Set<Scope>()
  #detach: (() => void) | undefined
  #outcome: Outcome | undefined
  #disposed = false

  constructor(parent: Scope | undefined, external: AbortSignal | undefined) {
    this.#parent = parent
    this.#external = external
    if (parent !== undefined) {
      parent.#catchUp()
      this.#follower = parent.#follower
      this.#outcome = parent.#outcome
    }
    if (external !== undefined) {
      this.#follower = this
      if (external.aborted) this.#outcome ??= external
    }
    if (this.#outcome !== undefined) {
      this.#controller.abort(this.#outcome.reason)
      return
    }
    if (external !== undefined) {
      this.#detach = onExternalAbort(external, () => {
        const top = this.#recordExternal(external) ?? this
        if (this.#outcome === undefined) this.#record(external, external)
        return () => top.#abort()
      })
    }
    if (parent !== undefined) parent.#children.add(this)
  }

  get signal(): AbortSignal {
    this.#catchUp()
    return this.#controller.signal
  }

  /** Whether the scope or any of its ancestors was disposed. */
  static isDisposed(scope: Scope | undefined): boolean {
    // Disposal reaches every attached descendant, so a scope without an outcome has none above it.
    if (scope === undefined || scope.#outcome === undefined) return false
    for (let current: Scope | undefined = scope; current; current = current.#parent) {
      if (current.#disposed) return true
    }
    return false
  }

  cancel(reason: unknown = new CancellationError()): void {
    this.#catchUp()
    if (this.#outcome !== undefined) return
    this.#record({ reason })
    this.#abort()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.cancel(new ScopeDisposedError())
  }

  [Symbol.dispose](): void {
    this.dispose()
  }

  /** Applies any cancellation whose notification has yet to reach this scope. */
  #catchUp(): void {
    const top = this.#recordExternal() ?? this
    if (top.#outcome !== undefined) top.#abort()
  }

  /**
   * Records an abort of an external signal followed by this scope or an
   * ancestor, preferring the outermost, and returns the scope it cancelled.
   * While `notifying` runs its listeners, any other aborted signal still
   * waiting to notify must have aborted earlier, so it takes precedence.
   */
  #recordExternal(notifying?: AbortSignal): Scope | undefined {
    if (this.#outcome !== undefined) return undefined
    let top: Scope | undefined
    let earlier: AbortSignal | undefined
    let scope = this.#follower
    while (scope !== undefined) {
      const external = scope.#external
      if (external?.aborted && external !== notifying) {
        top = scope
        earlier = external
      }
      scope = scope.#parent === undefined ? undefined : scope.#parent.#follower
    }
    if (top !== undefined && earlier !== undefined) top.#record(earlier, notifying)
    return top
  }

  /** Records an outcome for the subtree, except where an external signal aborted earlier. */
  #record(outcome: Outcome, notifying?: AbortSignal): void {
    this.#outcome = outcome
    const recorded: Scope[] = [this]
    for (const scope of recorded) {
      if (scope.#detach !== undefined) scope.#detach()
      scope.#detach = undefined
      for (const child of scope.#children) {
        if (child.#outcome !== undefined) continue
        const external = child.#external
        child.#outcome = external?.aborted && external !== notifying ? external : scope.#outcome
        recorded.push(child)
      }
    }
  }

  /** Aborts the recorded subtree's signals, descendants first, and releases it. */
  #abort(): void {
    if (this.#controller.signal.aborted) return
    const scopes: Scope[] = [this]
    for (const scope of scopes) for (const child of scope.#children) scopes.push(child)
    for (const scope of scopes.reverse()) {
      if (scope.#parent !== undefined) scope.#parent.#children.delete(scope)
      if (scope.#outcome !== undefined) scope.#controller.abort(scope.#outcome.reason)
    }
  }
}

/**
 * Creates a scope that its owner must dispose. Until it is cancelled or
 * disposed, its parent and external signal keep it alive. It starts cancelled if the
 * parent is cancelled or, failing that, if the external signal is aborted.
 *
 * @throws {TypeError} if the parent was not created by this package.
 * @throws {ScopeDisposedError} if the parent or one of its ancestors was disposed.
 */
export function createCancellationScope(options: CancellationScopeOptions = {}): CancellationScope {
  const { parent, signal } = options
  if (parent !== undefined && !(parent instanceof Scope)) {
    throw new TypeError('Expected a parent created by createCancellationScope()')
  }
  if (Scope.isDisposed(parent)) throw new ScopeDisposedError()
  return new Scope(parent, signal)
}

/**
 * Runs a callback in a new scope and disposes it once the callback settles,
 * preserving its result or failure. Work the callback leaves running is
 * cancelled, not awaited. Give independent background work its own root scope.
 *
 * Rejects without running the callback if the scope cannot be created or
 * starts cancelled, using the cancellation reason in the latter case.
 */
export async function withCancellationScope<Result>(
  callback: (scope: CancellationScope) => Result,
  options?: CancellationScopeOptions,
): Promise<Awaited<Result>> {
  const scope = createCancellationScope(options)
  try {
    scope.signal.throwIfAborted()
    return await callback(scope)
  } finally {
    scope.dispose()
  }
}
