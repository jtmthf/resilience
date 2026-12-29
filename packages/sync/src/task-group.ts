import {
  createCancellationScope,
  type Cancellation,
  type CancellationScope,
} from '@resiliencejs/cancellation'
import { cancelAfterClockFailure } from '@resiliencejs/cancellation/internal'
import { AsyncSignal } from './async-signal.js'
import { ClosedError } from './errors.js'
import type { AsyncDisposalHook } from './host-types.js'
import type { WaitOptions } from './waiter.js'

/** Shared by the children of a group. Read the signal only if work can use it. */
export type TaskContext = Pick<CancellationScope, 'signal' | 'deadline'>

type FailureMode = 'cancel' | 'collect'

export interface TaskGroupOptions extends WaitOptions {
  /**
   * What the first independent failure of a child does. `cancel`, the default, closes the group
   * and requests cancellation of the other children. `collect` lets them continue.
   */
  readonly failureMode?: FailureMode | undefined
}

const FAILURE_MODES: readonly unknown[] = ['cancel', 'collect'] satisfies FailureMode[]

interface ChildFailure {
  /** The child's position in spawn order. */
  readonly order: number
  readonly reason: unknown
}

interface Rejection {
  readonly reason: unknown
}

/** The cancelled group behind each error from a spawn that it refused. */
const refusals = new WeakMap<object, TaskGroup>()

/** One failure unchanged, or several as an AggregateError. A shared reason counts once. */
function combine(reasons: readonly unknown[]): unknown {
  const distinct = [...new Set(reasons)]
  if (distinct.length === 1) return distinct[0]
  return new AggregateError(distinct, 'Several tasks in the group failed')
}

/**
 * Whether an error is accepted, or combines only accepted ones as `Promise.any()` and leaving an
 * `await using` block do. An error that throws when inspected is not.
 */
function consistsOf(error: unknown, accepts: (part: unknown) => boolean): boolean {
  try {
    if (accepts(error)) return true
    // A cause of its own can hold another failure.
    if (!(error instanceof Error) || error.cause !== undefined) return false
    if (error instanceof AggregateError) {
      return error.errors.length > 0 && error.errors.every((part) => consistsOf(part, accepts))
    }
    // Compilers supply their own class on hosts without one, so check the shape.
    if (error.name !== 'SuppressedError' || !('error' in error && 'suppressed' in error)) {
      return false
    }
    return consistsOf(error.error, accepts) && consistsOf(error.suppressed, accepts)
  } catch {
    return false
  }
}

/** Whether work wrapped the abort reason in its own error, as the Node.js APIs do. */
function wrapsAbortReason(error: unknown, reason: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError' && error.cause === reason
}

/** Ends a group whose callback failed. Kept off the public class. */
let abandon: (group: TaskGroup, error: unknown) => Promise<never>

type State = 'open' | 'closing' | 'finishing' | 'done'

/**
 * Owns ordinary work until every child settles, including after cancellation.
 *
 * Declared with `await using`, it cancels and drains outstanding children at the end of the block.
 * Disposal then rejects with whatever no join has reported, except for its own cancellation.
 */
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- A computed method would not compile for consumers without the disposal declarations. The static block defines it.
export interface TaskGroup extends AsyncDisposalHook {}

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- See above.
export class TaskGroup {
  #state: State = 'open'
  #pending = 0
  #drained: AsyncSignal | undefined
  #scope: CancellationScope | undefined
  readonly #failureMode: FailureMode
  #spawned = 0
  #failures: ChildFailure[] | undefined
  /**
   * Why joining rejects. Until the group is done, it holds only an error from reading the
   * deadline, which a child failure replaces.
   */
  #rejection: Rejection | undefined
  /** The rejection that disposal need not report: one already delivered, or its own request. */
  #acknowledged: Rejection | undefined
  readonly #context: TaskContext

  static {
    abandon = (group, error): Promise<never> => group.#abandon(error)
    if (typeof Symbol.asyncDispose === 'symbol') {
      Object.defineProperty(TaskGroup.prototype, Symbol.asyncDispose, {
        value(this: TaskGroup): Promise<void> {
          return this.#dispose()
        },
        configurable: true,
        writable: true,
      })
    }
  }

  /** A supplied scope or signal cancels the group, independently of individual joins. */
  constructor({ scope, signal, failureMode = 'cancel' }: TaskGroupOptions = {}) {
    if (!FAILURE_MODES.includes(failureMode)) {
      throw new TypeError("Expected failureMode to be 'cancel' or 'collect'")
    }
    this.#failureMode = failureMode
    if (scope !== undefined || signal !== undefined) {
      this.#scope = createCancellationScope({ parent: scope, signal })
    }
    this.#context = TaskGroup.#createContext(this)
  }

  static #createContext(group: TaskGroup): TaskContext {
    return {
      get signal(): TaskContext['signal'] {
        return group.#cancellationScope.signal
      },
      get deadline(): TaskContext['deadline'] {
        return group.#cancellationScope.deadline
      },
    }
  }

  get #cancellationScope(): CancellationScope {
    return (this.#scope ??= createCancellationScope())
  }

  /** Registers and calls work immediately. Throws ClosedError synchronously after closure. */
  spawn<T>(work: (context: TaskContext) => T): Promise<Awaited<T>> {
    if (this.#scope?.cancellation !== undefined) {
      const refusal = new ClosedError()
      refusals.set(refusal, this)
      throw refusal
    }
    if (this.#state !== 'open') throw new ClosedError()
    // Counts suffice. Even a join inside work sees this child, and no result is retained.
    this.#pending++
    const order = this.#spawned++
    let child: Promise<Awaited<T>>
    try {
      child = Promise.resolve(work(this.#context))
    } catch (error) {
      child = Promise.reject(error)
    }
    child.then(this.#finish, (reason: unknown) => this.#fail({ order, reason }))
    return child
  }

  #fail(failure: ChildFailure): void {
    if (!consistsOf(failure.reason, this.#collateralCheck())) {
      this.#failures ??= []
      this.#failures.push(failure)
      if (this.#failureMode === 'cancel') this.cancel(failure.reason)
    }
    this.#finish()
  }

  /** Recognizes an error that only passes on the current cancellation of this group, if any. */
  #collateralCheck(): (error: unknown) => boolean {
    let cancellation: Cancellation | undefined
    try {
      cancellation = this.#scope?.cancellation
    } catch {
      // The deadline clock failed, so nothing has cancelled the group yet.
    }
    if (cancellation === undefined) return () => false
    const { reason } = cancellation
    return (error) =>
      error === reason ||
      wrapsAbortReason(error, reason) ||
      (error instanceof ClosedError && refusals.get(error) === this)
  }

  readonly #finish = (): void => {
    this.#pending--
    this.#complete()
  }

  /** Closes membership before notifying children. Cancellation never ends a child early. */
  cancel(reason?: unknown): void {
    if (this.#state === 'finishing' || this.#state === 'done') return
    this.#state = 'closing'
    const scope = this.#cancellationScope
    try {
      scope.cancel(reason)
    } catch (error) {
      this.#rejection ??= { reason: error }
      cancelAfterClockFailure(scope, reason)
    }
    this.#complete()
  }

  #complete(): void {
    if (this.#pending !== 0 || this.#state !== 'closing') return
    // Both reads of the deadline clock can fail or reenter join through abort listeners.
    // Keep those joins waiting until the terminal result is fixed.
    this.#state = 'finishing'
    try {
      this.#rejection = this.#combineFailures() ?? this.#rejection ?? this.#scope?.cancellation
    } catch (error) {
      this.#rejection = { reason: error }
    }
    try {
      this.#scope?.dispose()
    } catch (error) {
      this.#rejection ??= { reason: error }
      if (this.#scope !== undefined) cancelAfterClockFailure(this.#scope, error)
    }
    this.#state = 'done'
    this.#drained?.set()
  }

  #combineFailures(): Rejection | undefined {
    if (this.#failures === undefined) return undefined
    this.#failures.sort((left, right) => left.order - right.order)
    return { reason: combine(this.#failures.map(({ reason }) => reason)) }
  }

  /** Closes membership forever. Interruption ends only this caller's wait. */
  async join(options?: WaitOptions): Promise<void> {
    if (this.#state === 'open') this.#state = 'closing'
    this.#complete()
    if (this.#state !== 'done' || options !== undefined) await this.#drain(options)
    if (this.#rejection !== undefined) {
      this.#acknowledged = this.#rejection
      throw this.#rejection.reason
    }
  }

  #drain(options?: WaitOptions): Promise<void> {
    const drained = (this.#drained ??= new AsyncSignal())
    if (this.#state === 'done') drained.set()
    return drained.wait(options)
  }

  async #dispose(): Promise<void> {
    if (this.#state === 'open') this.#state = 'closing'
    if (this.#pending !== 0) this.#cancelForDisposal()
    this.#complete()
    await this.#drain()
    const rejection = this.#rejection
    if (rejection === undefined || rejection === this.#acknowledged) return
    this.#acknowledged = rejection
    throw rejection.reason
  }

  #cancelForDisposal(): void {
    const scope = this.#cancellationScope
    try {
      if (scope.cancellation !== undefined) return
    } catch {
      // Unlike cancel(), disposing the scope tolerates a failing deadline clock.
    }
    scope.dispose()
    // The deadline can still pass before the scope is disposed.
    const { cancellation } = scope
    if (cancellation?.source === 'disposal') this.#acknowledged = cancellation
  }

  /** Cancels and drains, then rejects with the callback's error and any other failure. */
  async #abandon(error: unknown): Promise<never> {
    // A join that is still pending has yet to tell the callback anything.
    const delivered = this.#rejection !== undefined && this.#rejection === this.#acknowledged
    // Cancelling below can make this error the reason itself.
    const isCollateral = this.#collateralCheck()
    this.cancel(error)
    await this.#drain()
    // An error thrown after a join reported the failures replaces them.
    const rejection = this.#rejection
    if (delivered || rejection === undefined) throw error
    this.#acknowledged = rejection
    const failures = this.#failures?.map(({ reason }) => reason) ?? []
    if (consistsOf(error, (part) => failures.includes(part) || isCollateral(part))) {
      throw rejection.reason
    }
    // The callback started before any child.
    throw combine([error, ...failures])
  }
}

/** Runs a scope and returns its result only after every child finishes. */
export async function withTaskGroup<T>(
  work: (group: TaskGroup) => T,
  options?: TaskGroupOptions,
): Promise<Awaited<T>> {
  const group = new TaskGroup(options)
  let result: Awaited<T>
  try {
    result = await work(group)
  } catch (error) {
    return abandon(group, error)
  }
  await group.join()
  return result
}
