import { createSubscriber } from '@resilience/subscription'
import { Deadline, type Duration, type TimerHandle, type TimeSource } from '@resilience/time'
import { CancellationError, DeadlineExceededError, ScopeDisposedError } from './errors.js'
import type { DisposalHook, NativeSignal } from './host-types.js'

type DeadlineTimeSource = Pick<TimeSource, 'monotonicNow' | 'schedule'>

// Record every cancellation before any scope listener can request cancellation again.
type AbortHandler = () => () => void
const onExternalAbort = createSubscriber<AbortHandler>((handlers) => {
  const steps: (() => void)[] = []
  for (const handle of handlers) steps.push(handle())
  for (const notify of steps) notify()
})

export interface CancellationScopeOptions {
  /** Attaches the scope to a parent, whose cancellation and disposal reach it. */
  readonly parent?: CancellationScope | undefined
  /** An external signal that also cancels the scope. */
  readonly signal?: NativeSignal | undefined
  /** The latest this scope may remain active, constrained by any parent deadline. */
  readonly deadline?: Deadline | undefined
  /** The time source on which a finite deadline is enforced. */
  readonly time?: DeadlineTimeSource | undefined
}

/**
 * What cancelled a scope: a `cancel()` call, an external signal, enforcement of
 * a deadline or disposal.
 */
export type CancellationSource = 'explicit' | 'external' | 'deadline' | 'disposal'

/** The request that cancelled a scope. */
export interface Cancellation {
  /**
   * The origin of the request. Only a deadline this package enforced reports
   * `deadline`. A signal that aborts with a {@link DeadlineExceededError} is
   * still `external`, even if it belongs to another scope.
   */
  readonly source: CancellationSource
  /** The original reason, identical to `signal.reason`. */
  readonly reason: unknown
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
   * Aborts with the first reason from the parent, the external signal, this
   * scope's deadline or this scope, after the signals of attached descendants.
   * Reading this property is always current. A signal saved earlier can lag
   * inside a listener on the external signal or on another branch, but catches
   * up before the call that requested cancellation returns.
   */
  readonly signal: NativeSignal
  /**
   * The request that cancelled this scope, or undefined while it is active.
   * Descendants cancelled by an ancestor report the ancestor's source and
   * reason, unless their own deadline had already expired. Like
   * {@link signal}, reading this property is always current.
   */
  readonly cancellation: Cancellation | undefined
  /** The effective deadline, inherited from the parent when that limit is earlier. */
  readonly deadline: Deadline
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

function cancellationFrom(source: CancellationSource, reason: unknown): Cancellation {
  return Object.freeze({ source, reason })
}

function externalCancellation(signal: AbortSignal): Cancellation {
  return cancellationFrom('external', signal.reason)
}

/**
 * Cancelling first records the cancellation throughout the subtree, then aborts
 * the native signals from the leaves up. Listeners run only in the second
 * step, so nothing they do can replace a recorded source or reason.
 */
class Scope implements CancellationScope {
  readonly #controller = new AbortController()
  readonly #parent: Scope | undefined
  readonly #external: AbortSignal | undefined
  /** The nearest scope with an external signal, starting from this one. */
  readonly #follower: Scope | undefined
  readonly #children = new Set<Scope>()
  readonly #deadline: Deadline
  readonly #deadlineEnforcer: Scope | undefined
  readonly #time: DeadlineTimeSource | undefined
  #deadlineTimer: TimerHandle | undefined
  #detach: (() => void) | undefined
  #cancellation: Cancellation | undefined
  #disposed = false

  constructor({
    parent,
    signal: external,
    deadline = Deadline.never,
    time,
  }: Omit<CancellationScopeOptions, 'parent'> & { parent: Scope | undefined }) {
    this.#parent = parent
    this.#external = external
    this.#time = time ?? (parent === undefined ? undefined : parent.#time)
    const parentFollower = parent === undefined ? undefined : parent.#follower
    this.#follower = external === undefined ? parentFollower : this
    this.#cancellation = Scope.#initialCancellation(parent, external)
    this.#deadline = this.#resolveDeadline(deadline)
    const ownsDeadline = parent === undefined || parent.#deadline !== this.#deadline
    if (this.#deadline.isUnlimited) {
      this.#deadlineEnforcer = undefined
    } else {
      this.#deadlineEnforcer = ownsDeadline ? this : parent.#deadlineEnforcer
    }

    if (parent !== undefined) this.#cancellation ??= parent.#catchUp()
    if (this.#cancellation !== undefined) {
      this.#controller.abort(this.#cancellation.reason)
      return
    }
    if (!this.#startDeadline(ownsDeadline)) return
    if (external !== undefined) this.#subscribeToExternal(external)
    if (parent !== undefined) parent.#children.add(this)
  }

  static #initialCancellation(
    parent: Scope | undefined,
    external: AbortSignal | undefined,
  ): Cancellation | undefined {
    let cancellation: Cancellation | undefined
    if (parent !== undefined) {
      parent.#catchUpExternal()
      cancellation = parent.#cancellation
    }
    if (external?.aborted === true) cancellation ??= externalCancellation(external)
    return cancellation
  }

  #resolveDeadline(requested: Deadline): Deadline {
    const parent = this.#parent
    if (parent === undefined) return requested
    try {
      return parent.#deadline.constrain(requested)
    } catch (error) {
      // Pre-aborted inputs take precedence over an incompatible requested deadline.
      if (this.#cancellation === undefined || !(error instanceof RangeError)) throw error
      return parent.#deadline
    }
  }

  /** Validates and arms the deadline, returning false if it cancels the scope immediately. */
  #startDeadline(ownsDeadline: boolean): boolean {
    const deadline = this.#deadline
    const time = this.#time
    if (!deadline.isUnlimited && time !== undefined && !deadline.isAnchoredTo(time)) {
      throw new RangeError('Deadline must use the same monotonic timeline as the scope time source')
    }
    const remaining = deadline.remaining()
    if (remaining?.nanoseconds === 0n) {
      this.#cancellation = cancellationFrom('deadline', new DeadlineExceededError())
      this.#controller.abort(this.#cancellation.reason)
      return false
    }
    if (ownsDeadline && remaining !== undefined) this.#armDeadline(remaining)
    return true
  }

  #subscribeToExternal(external: AbortSignal): void {
    try {
      this.#detach = onExternalAbort(external, () => {
        const top = this.#recordExternal(external) ?? this
        if (this.#cancellation === undefined) {
          this.#record(externalCancellation(external), external)
        }
        return (): void => top.#abort()
      })
    } catch (error) {
      this.#releaseDeadlineTimer()
      throw error
    }
  }

  get signal(): AbortSignal {
    this.#catchUp()
    return this.#controller.signal
  }

  get cancellation(): Cancellation | undefined {
    return this.#catchUp()
  }

  get deadline(): Deadline {
    return this.#deadline
  }

  /** Whether the scope or any of its ancestors was disposed. */
  static isDisposed(scope: Scope | undefined): boolean {
    // Disposal reaches every attached descendant, so an active scope has no disposed ancestor.
    if (scope === undefined || scope.#cancellation === undefined) return false
    for (let current: Scope | undefined = scope; current; current = current.#parent) {
      if (current.#disposed) return true
    }
    return false
  }

  cancel(reason: unknown = new CancellationError()): void {
    this.#request(cancellationFrom('explicit', reason))
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#request(cancellationFrom('disposal', new ScopeDisposedError()))
  }

  [Symbol.dispose](): void {
    this.dispose()
  }

  /** Cancels the subtree unless an earlier cancellation already won. */
  #request(cancellation: Cancellation): void {
    if (this.#catchUp() !== undefined) return
    this.#record(cancellation)
    this.#abort()
  }

  /** Applies any cancellation whose notification has yet to reach this scope. */
  #catchUp(): Cancellation | undefined {
    this.#catchUpExternal()
    const enforcer = this.#deadlineEnforcer
    if (this.#cancellation === undefined && enforcer !== undefined) enforcer.#expireIfDue()
    return this.#cancellation
  }

  /** Applies external cancellations still waiting for notification. */
  #catchUpExternal(): void {
    const top = this.#recordExternal() ?? this
    if (top.#cancellation !== undefined) top.#abort()
  }

  /** Cancels the subtree of the scope enforcing a deadline once monotonic time reaches it. */
  #expireIfDue(): void {
    if (this.#cancellation !== undefined) return
    const remaining = this.#deadline.remaining()
    if (remaining === undefined || remaining.nanoseconds > 0n) return
    this.#record(cancellationFrom('deadline', new DeadlineExceededError()))
    this.#abort()
  }

  #deadlineFired(): void {
    this.#deadlineTimer = undefined
    if (this.#cancellation !== undefined) return
    if (this.#catchUp() !== undefined) return
    const remaining = this.#deadline.remaining()
    if (remaining === undefined) return
    if (remaining.nanoseconds === 0n) {
      this.#expireIfDue()
      return
    }
    this.#armDeadline(remaining)
  }

  #armDeadline(remaining: Duration): void {
    const time = this.#time
    if (time === undefined) {
      throw new TypeError('A scope with a finite deadline requires a time source')
    }
    this.#deadlineTimer = time.schedule(remaining, () => this.#deadlineFired())
  }

  #releaseDeadlineTimer(): void {
    const timer = this.#deadlineTimer
    if (timer === undefined) return
    this.#deadlineTimer = undefined
    try {
      timer.cancel()
    } catch {
      // A faulty timer must not interrupt subtree cancellation or replace
      // the operation's outcome. A late callback sees the recorded request.
    }
  }

  /**
   * Records an abort of an external signal followed by this scope or an
   * ancestor, preferring the outermost, and returns the scope it cancelled.
   * While `notifying` runs its listeners, any other aborted signal still
   * waiting to notify must have aborted earlier, so it takes precedence.
   */
  #recordExternal(notifying?: AbortSignal): Scope | undefined {
    if (this.#cancellation !== undefined) return undefined
    let top: Scope | undefined
    let earlier: AbortSignal | undefined
    let scope = this.#follower
    while (scope !== undefined) {
      const external = scope.#external
      if (external?.aborted === true && external !== notifying) {
        top = scope
        earlier = external
      }
      scope = scope.#parent === undefined ? undefined : scope.#parent.#follower
    }
    if (top !== undefined && earlier !== undefined) {
      top.#record(externalCancellation(earlier), notifying)
    }
    return top
  }

  /** Records a cancellation for the subtree, except where an external signal aborted earlier. */
  #record(cancellation: Cancellation, notifying?: AbortSignal): void {
    this.#cancellation = this.#winner(cancellation)
    const recorded: Scope[] = [this]
    for (const scope of recorded) {
      if (scope.#detach !== undefined) scope.#detach()
      scope.#detach = undefined
      scope.#releaseDeadlineTimer()
      for (const child of scope.#children) {
        if (child.#cancellation !== undefined) continue
        const external = child.#external
        if (external?.aborted === true && external !== notifying) {
          child.#cancellation = child.#winner(externalCancellation(external))
        } else if (child.#deadline !== scope.#deadline && scope.#cancellation !== undefined) {
          child.#cancellation = child.#winner(scope.#cancellation)
        } else {
          child.#cancellation = scope.#cancellation
        }
        recorded.push(child)
      }
    }
  }

  // Pre-aborted inputs win at construction. A live request can arrive after a
  // deadline whose timer is still waiting for delivery, which must win whether
  // or not anything read the scope in between.
  #winner(request: Cancellation): Cancellation {
    if (request.source !== 'deadline' && this.#deadline.remaining()?.nanoseconds === 0n) {
      return cancellationFrom('deadline', new DeadlineExceededError())
    }
    return request
  }

  /** Aborts the recorded subtree's signals, descendants first, and releases it. */
  #abort(): void {
    if (this.#controller.signal.aborted) return
    const scopes: Scope[] = [this]
    for (const scope of scopes) for (const child of scope.#children) scopes.push(child)
    for (const scope of scopes.reverse()) {
      if (scope.#parent !== undefined) scope.#parent.#children.delete(scope)
      if (scope.#cancellation !== undefined) scope.#controller.abort(scope.#cancellation.reason)
    }
  }
}

/**
 * Creates a scope that its owner must dispose. Until it is cancelled or
 * disposed, its parent, external signal and deadline keep it alive. It starts
 * cancelled if the parent is cancelled or, failing that, if the external
 * signal is aborted or the effective deadline has expired.
 *
 * @throws {TypeError} if the parent was not created by this package or a finite deadline needs a time source.
 * @throws {RangeError} if a finite deadline is on another monotonic timeline than the time source.
 * @throws {ScopeDisposedError} if the parent or one of its ancestors was disposed.
 */
export function createCancellationScope(options: CancellationScopeOptions = {}): CancellationScope {
  const { parent, signal, deadline, time } = options
  if (parent !== undefined && !(parent instanceof Scope)) {
    throw new TypeError('Expected a parent created by createCancellationScope()')
  }
  if (Scope.isDisposed(parent)) throw new ScopeDisposedError()
  return new Scope({ parent, signal, deadline, time })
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
