import { createSubscriber } from '@resiliencejs/subscription'
import { Deadline, Duration, type TimerHandle, type TimeSource } from '@resiliencejs/time'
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
   * have no effect. Disposal still completes if the time source throws while
   * checking the deadline; that error is not reported.
   */
  dispose(): void
}

/**
 * A recorded cancellation. It creates its reason only once something reads it, because every
 * scope is eventually disposed and an error that nobody sees would cost more than the rest of
 * the scope.
 */
class Request {
  readonly source: CancellationSource
  readonly #createReason: () => unknown
  #cancellation: Cancellation | undefined

  constructor(source: CancellationSource, createReason: () => unknown) {
    this.source = source
    this.#createReason = createReason
  }

  /** The same object, and so the same reason, for every scope that the request reached. */
  get cancellation(): Cancellation {
    this.#cancellation ??= Object.freeze({ source: this.source, reason: this.#createReason() })
    return this.#cancellation
  }
}

function deadlineRequest(): Request {
  return new Request('deadline', () => new DeadlineExceededError())
}

function externalRequest({ reason }: AbortSignal): Request {
  return new Request('external', () => reason)
}

const errors: { stackTraceLimit?: number | undefined } = Error

/**
 * Every scope whose signal was read needs a reason when it ends. Its stack would only show
 * who disposed it, and capturing one costs more than the rest of the scope.
 */
function createDisposalReason(): ScopeDisposedError {
  const limit = errors.stackTraceLimit
  // Only V8 and JavaScriptCore have the limit, and setting it elsewhere would leave it behind.
  if (limit === undefined) return new ScopeDisposedError()
  try {
    errors.stackTraceLimit = 0
  } catch {
    // A host that locks down its globals keeps the stack.
    return new ScopeDisposedError()
  }
  try {
    return new ScopeDisposedError()
  } finally {
    errors.stackTraceLimit = limit
  }
}

/** Receives the source alone, so that a listener indifferent to the reason never creates it. */
export type CancellationListener = (source: CancellationSource) => void

/** A scope with an external signal, linked to the nearest ancestor that has one. */
interface Follower {
  readonly scope: Scope
  readonly external: AbortSignal
  readonly outer: Follower | undefined
}

interface RecordContext {
  /** The external signal whose abort notification is in progress, if any. */
  readonly notifying?: AbortSignal | undefined
  /** Whether a throwing deadline clock should be ignored. */
  readonly ignoreClockErrors?: boolean | undefined
}

interface StartedScopeOptions {
  readonly deadline: Deadline
  readonly time: DeadlineTimeSource
  /** Starts the timer of a deadline that is known to have time left. */
  readonly arm: (expire: () => void) => TimerHandle
}

interface ScopeOptions
  extends Omit<CancellationScopeOptions, 'parent'>, Partial<Pick<StartedScopeOptions, 'arm'>> {
  readonly parent?: Scope | undefined
}

const STRICT_RECORD: RecordContext = {}
const TOLERANT_RECORD: RecordContext = { ignoreClockErrors: true }

function recordContext(
  notifying: AbortSignal | undefined,
  ignoreClockErrors: boolean,
): RecordContext {
  if (notifying === undefined) return ignoreClockErrors ? TOLERANT_RECORD : STRICT_RECORD
  return { notifying, ignoreClockErrors }
}

/**
 * Cancelling first records the cancellation throughout the subtree, then aborts
 * the native signals from the leaves up. Listeners run only in the second
 * step, so nothing they do can replace a recorded source or reason. If a clock
 * or timer asks for the second step early, the rest is recorded first.
 */
class Scope implements CancellationScope {
  /** Created when something first reads the signal, which most scopes never see. */
  #controller: AbortController | undefined
  #listeners: CancellationListener[] | undefined
  readonly #parent: Scope | undefined
  readonly #external: AbortSignal | undefined
  /** This scope if it has an external signal, otherwise its nearest ancestor that does. */
  readonly #follower: Follower | undefined
  #children: Set<Scope> | undefined
  readonly #deadline: Deadline
  readonly #deadlineEnforcer: Scope
  readonly #time: DeadlineTimeSource | undefined
  #deadlineTimer: TimerHandle | undefined
  #detach: (() => void) | undefined
  #request: Request | undefined
  /** Whether listeners have been told of the request. */
  #aborted = false
  #disposed = false

  constructor({ parent, signal: external, deadline = Deadline.never, time, arm }: ScopeOptions) {
    this.#parent = parent
    this.#external = external
    this.#time = time ?? (parent === undefined ? undefined : parent.#time)
    const outer = parent === undefined ? undefined : parent.#follower
    this.#follower = external === undefined ? outer : { scope: this, external, outer }
    this.#request = Scope.#initialRequest(parent, external)
    this.#deadline = this.#resolveDeadline(deadline)
    const ownsDeadline = parent === undefined || parent.#deadline !== this.#deadline
    this.#deadlineEnforcer = ownsDeadline ? this : parent.#deadlineEnforcer

    // Reading the signal of a scope that starts cancelled aborts it.
    if (this.#request !== undefined) return
    if (arm !== undefined) this.#deadlineTimer = arm(() => this.#deadlineFired())
    else if (!this.#startDeadline(ownsDeadline)) return
    if (external !== undefined) this.#subscribeToExternal(external)
    if (parent !== undefined) parent.#adopt(this)
  }

  #adopt(child: Scope): void {
    // The clock or timer of the child can have cancelled this scope meanwhile.
    if (this.#request !== undefined) return child.#inherit(this.#request)
    this.#children ??= new Set()
    this.#children.add(child)
  }

  static #initialRequest(
    parent: Scope | undefined,
    external: AbortSignal | undefined,
  ): Request | undefined {
    const inherited = parent === undefined ? undefined : parent.#catchUp()
    // Checking expiry can run abort listeners that dispose the parent or an ancestor.
    if (Scope.isDisposed(parent)) throw new ScopeDisposedError()
    if (inherited !== undefined) return inherited
    return external?.aborted === true ? externalRequest(external) : undefined
  }

  #resolveDeadline(requested: Deadline): Deadline {
    const parent = this.#parent
    if (parent === undefined) return requested
    try {
      return parent.#deadline.constrain(requested)
    } catch (error) {
      // Pre-aborted inputs take precedence over an incompatible requested deadline.
      if (this.#request === undefined || !(error instanceof RangeError)) throw error
      return parent.#deadline
    }
  }

  /** Validates and arms the deadline, returning false if it cancels the scope immediately. */
  #startDeadline(ownsDeadline: boolean): boolean {
    const deadline = this.#deadline
    const time = this.#time
    if (time !== undefined && !deadline.isAnchoredTo(time)) {
      throw new RangeError('Deadline must use the same monotonic timeline as the scope time source')
    }
    // Reading the parent already enforced a deadline that it shares.
    if (!ownsDeadline) return true
    const remaining = deadline.remaining()
    if (remaining?.equals(Duration.zero) === true) {
      this.#request = deadlineRequest()
      return false
    }
    this.#armDeadline(remaining)
    return true
  }

  #subscribeToExternal(external: AbortSignal): void {
    try {
      this.#detach = onExternalAbort(external, () => {
        const top = this.#recordExternal(external) ?? this
        return (): void => top.#abort()
      })
    } catch (error) {
      this.#releaseDeadlineTimer()
      throw error
    }
  }

  get signal(): AbortSignal {
    const request = this.#catchUp()
    if (this.#controller === undefined) {
      this.#controller = new AbortController()
      // Catching up has already told the listeners, so only the new signal is behind.
      if (request !== undefined) this.#controller.abort(request.cancellation.reason)
    }
    return this.#controller.signal
  }

  get cancellation(): Cancellation | undefined {
    return this.#catchUp()?.cancellation
  }

  get deadline(): Deadline {
    return this.#deadline
  }

  /** Whether the scope or any of its ancestors was disposed. */
  static isDisposed(scope: Scope | undefined): boolean {
    // Disposal reaches every attached descendant, so an active scope has no disposed ancestor.
    if (scope === undefined || scope.#request === undefined) return false
    for (let current: Scope | undefined = scope; current; current = current.#parent) {
      if (current.#disposed) return true
    }
    return false
  }

  cancel(reason: unknown = new CancellationError()): void {
    this.#apply(new Request('explicit', () => reason))
  }

  /** Cancels with a reason that is created only if something reads it. */
  static cancelLazily(scope: Scope, createReason: () => unknown): void {
    scope.#apply(new Request('explicit', createReason))
  }

  /** Calls back once an active scope is cancelled, before its signal aborts. */
  static listen(scope: Scope, listener: CancellationListener): boolean {
    // A deadline that is already overdue calls back once something enforces it.
    const top = scope.#recordExternal() ?? scope
    if (top.#request !== undefined) top.#abort()
    if (scope.#request !== undefined) return false
    if (scope.#listeners === undefined) scope.#listeners = [listener]
    else scope.#listeners.push(listener)
    return true
  }

  /** Disposes a scope that nothing else could have disposed, and reports whether it was active. */
  static finish(scope: Scope): boolean {
    if (scope.#catchUp() !== undefined) {
      scope.#disposed = true
      return false
    }
    scope.#disposed = true
    scope.#record(new Request('disposal', createDisposalReason))
    scope.#abort()
    return true
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    const ignoreClockErrors = true
    this.#apply(new Request('disposal', createDisposalReason), ignoreClockErrors)
  }

  [Symbol.dispose](): void {
    this.dispose()
  }

  /** Cancels the subtree unless an earlier cancellation already won. */
  #apply(request: Request, ignoreClockErrors = false): void {
    if (this.#catchUp(ignoreClockErrors) !== undefined) return
    this.#record(request, ignoreClockErrors ? TOLERANT_RECORD : STRICT_RECORD)
    this.#abort()
  }

  static cancelAfterClockFailure(scope: Scope, reason: unknown = new CancellationError()): void {
    if (scope.#request === undefined) {
      const earlier = scope.#abortedFollower()
      scope.#record(
        earlier === undefined
          ? new Request('explicit', () => reason)
          : externalRequest(earlier.external),
      )
    }
    // A sibling's clock can fail after the parent records this request but before notification.
    scope.#abort()
  }

  /** Applies any cancellation whose notification has yet to reach this scope. */
  #catchUp(ignoreClockErrors = false): Request | undefined {
    const top = this.#recordExternal(undefined, ignoreClockErrors) ?? this
    if (top.#request !== undefined) top.#abort()
    if (this.#request === undefined) this.#deadlineEnforcer.#expireIfDue(ignoreClockErrors)
    // The clock can have cancelled this scope and then failed before anyone was told.
    if (this.#request !== undefined) this.#abort()
    return this.#request
  }

  /** Cancels the subtree of the scope enforcing a deadline once monotonic time reaches it. */
  #expireIfDue(ignoreClockErrors = false): void {
    if (!this.#expired(ignoreClockErrors)) return
    this.#record(deadlineRequest(), ignoreClockErrors ? TOLERANT_RECORD : STRICT_RECORD)
    this.#abort()
  }

  #expired(ignoreClockErrors: boolean): boolean {
    if (!ignoreClockErrors) return this.#deadline.hasExpired
    try {
      return this.#deadline.hasExpired
    } catch {
      // A faulty clock must not interrupt disposal.
      return false
    }
  }

  #deadlineFired(): void {
    this.#deadlineTimer = undefined
    // A faulty timer can call back while released, before descendants are recorded.
    if (this.#request !== undefined) return
    // A timer can fire before monotonic time reaches the deadline.
    if (this.#catchUp() === undefined) this.#armDeadline(this.#deadline.remaining())
  }

  #armDeadline(remaining: Duration | undefined): void {
    if (remaining === undefined) return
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
   * waiting to notify must have aborted earlier, so it takes precedence among
   * descendants. Ancestors following `notifying` subscribed first, so they
   * have already recorded it here.
   */
  #recordExternal(notifying?: AbortSignal, ignoreClockErrors = false): Scope | undefined {
    if (this.#request !== undefined) return undefined
    const outermost = this.#abortedFollower()
    if (outermost === undefined) return undefined
    const { scope, external } = outermost
    scope.#record(
      scope.#winner(externalRequest(external), ignoreClockErrors),
      recordContext(notifying, ignoreClockErrors),
    )
    return scope
  }

  #abortedFollower(): Follower | undefined {
    let outermost: Follower | undefined
    for (let follower = this.#follower; follower; follower = follower.outer) {
      if (follower.external.aborted) outermost = follower
    }
    return outermost
  }

  /**
   * Records a cancellation for the subtree, except where an external signal
   * aborted or a descendant's own deadline expired earlier. Callers check this
   * scope's own deadline first.
   */
  #record(
    request: Request,
    { notifying, ignoreClockErrors = false }: RecordContext = STRICT_RECORD,
  ): void {
    // Reading a clock to choose the request can already have cancelled this scope.
    this.#request ??= request
    this.#release()
    if (this.#children === undefined) return
    const recorded: Scope[] = [this]
    for (const scope of recorded) {
      for (const child of scope.#children ?? []) {
        if (child.#request !== undefined) continue
        const external = child.#external
        let received = scope.#request
        if (external?.aborted === true && external !== notifying) {
          received = child.#winner(externalRequest(external), ignoreClockErrors)
        } else if (child.#deadline !== scope.#deadline && received !== undefined) {
          received = child.#winner(received, ignoreClockErrors)
        }
        child.#request ??= received
        child.#release()
        recorded.push(child)
      }
    }
  }

  /** Stops following the external signal and the deadline, which can no longer matter. */
  #release(): void {
    if (this.#detach !== undefined) this.#detach()
    this.#detach = undefined
    this.#releaseDeadlineTimer()
  }

  // Pre-aborted inputs win at construction. A live request can arrive after a
  // deadline whose timer is still waiting for delivery, which must win whether
  // or not anything read the scope in between.
  #winner(request: Request, ignoreClockErrors = false): Request {
    return this.#expired(ignoreClockErrors) ? deadlineRequest() : request
  }

  /**
   * Records the request of a cancelled parent unless there is an earlier one.
   * Reading a clock here could recurse without end, so this misses a deadline
   * that has passed unnoticed. An external signal that has aborted always wins.
   */
  #inherit(request: Request | undefined): void {
    this.#request ??= this.#external?.aborted === true ? externalRequest(this.#external) : request
    this.#release()
  }

  /**
   * Aborts the recorded subtree's signals, descendants first, and releases it.
   * A clock or timer can ask for this while the subtree is still being recorded,
   * or have failed then, so this first records whoever is left.
   */
  #abort(): void {
    if (this.#aborted) return
    if (this.#children === undefined) return this.#notify()
    const scopes: Scope[] = [this]
    for (const scope of scopes) {
      for (const child of scope.#children ?? []) {
        if (child.#request === undefined) child.#inherit(scope.#request)
        scopes.push(child)
      }
    }
    for (const scope of scopes.reverse()) scope.#notify()
  }

  #notify(): void {
    if (this.#parent !== undefined) this.#parent.#children?.delete(this)
    const request = this.#request
    if (this.#aborted || request === undefined) return
    this.#aborted = true
    const listeners = this.#listeners
    this.#listeners = undefined
    if (listeners !== undefined) for (const listener of listeners) listener(request.source)
    this.#controller?.abort(request.cancellation.reason)
  }
}

/**
 * Calls back when a live scope is cancelled, before its signal aborts and after its
 * descendants are told. Returns false for a scope that is already cancelled, which never
 * calls back.
 *
 * @throws {TypeError} if the scope was not created by this package.
 */
export function whenCancelled(scope: CancellationScope, listener: CancellationListener): boolean {
  return Scope.listen(requireScope(scope), listener)
}

/**
 * Cancels a scope as `cancel()` does, but creates the reason only if something reads it.
 *
 * @throws {TypeError} if the scope was not created by this package.
 */
export function cancelLazily(scope: CancellationScope, createReason: () => unknown): void {
  Scope.cancelLazily(requireScope(scope), createReason)
}

/**
 * Creates a scope whose deadline the caller has just started, along with its timer, so that
 * nothing has to read the clock again.
 */
export function createStartedScope(options: StartedScopeOptions): CancellationScope {
  return new Scope(options)
}

/**
 * Disposes a scope and returns whether it was still active, checking its deadline once.
 *
 * @throws whatever its clock throws, which leaves the scope as it was.
 * @throws {TypeError} if the scope was not created by this package.
 */
export function finishScope(scope: CancellationScope): boolean {
  return Scope.finish(requireScope(scope))
}

/** Ends an owned leaf scope when cancellation or disposal failed to read its deadline. */
export function cancelAfterClockFailure(scope: CancellationScope, reason: unknown): void {
  Scope.cancelAfterClockFailure(requireScope(scope), reason)
}

function requireScope(scope: CancellationScope): Scope {
  if (scope instanceof Scope) return scope
  throw new TypeError('Expected a scope created by createCancellationScope()')
}

/**
 * Creates a scope that its owner must dispose. Until it is cancelled or
 * disposed, its parent, external signal and deadline keep it alive. It starts
 * cancelled if the parent is cancelled, including when its deadline has
 * expired but its timer is late. Otherwise an already-aborted external
 * signal takes precedence over the child's own deadline.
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
  // Refuse before reading the parent, which could abort its signal early.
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
