import { CancellationError, ScopeDisposedError } from './errors.js'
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
  /** Aborts with the first reason from the parent, the external signal or this scope. */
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

class Scope implements CancellationScope {
  readonly #controller = new AbortController()
  readonly #parent: Scope | undefined
  readonly #signal: AbortSignal
  #disposed = false

  constructor(parent: Scope | undefined, external: AbortSignal | undefined) {
    this.#parent = parent
    // Already aborted sources take precedence in this order. A live source aborts every
    // dependent signal before notifying any listener, so listeners cannot change the reason.
    // Sources hold dependents weakly. Aborting one ends its subscription, though the host may
    // keep the empty weak entry until garbage collection because any() cannot unsubscribe.
    const sources = [parent?.signal, external, this.#controller.signal]
    this.#signal = AbortSignal.any(sources.filter((source) => source !== undefined))
  }

  get signal(): AbortSignal {
    return this.#signal
  }

  /** Whether the scope or any of its ancestors was disposed. */
  static isDisposed(scope: Scope | undefined): boolean {
    for (let current = scope; current !== undefined; current = current.#parent) {
      if (current.#disposed) return true
    }
    return false
  }

  cancel(reason: unknown = new CancellationError()): void {
    this.#controller.abort(reason)
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#controller.abort(new ScopeDisposedError())
  }

  [Symbol.dispose](): void {
    this.dispose()
  }
}

/**
 * Creates a scope that its owner must dispose. It starts cancelled if the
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
