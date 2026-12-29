import { createCancellationScope, type CancellationScope } from '@resiliencejs/cancellation'
import { cancelAfterClockFailure } from '@resiliencejs/cancellation/internal'
import { AsyncSignal } from './async-signal.js'
import { ClosedError } from './errors.js'
import type { WaitOptions } from './waiter.js'

/** Shared by the children of a group. Read the signal only if work can use it. */
export type TaskContext = Pick<CancellationScope, 'signal' | 'deadline'>

type State = 'open' | 'closing' | 'finishing' | 'done'

/** Owns ordinary work until every child settles, including after cancellation. */
export class TaskGroup {
  #state: State = 'open'
  #pending = 0
  #drained: AsyncSignal | undefined
  #scope: CancellationScope | undefined
  #failure: { reason: unknown } | undefined
  readonly #context: TaskContext

  /** A supplied scope or signal cancels the group, independently of individual joins. */
  constructor({ scope, signal }: WaitOptions = {}) {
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
    if (this.#scope?.cancellation !== undefined || this.#state !== 'open') throw new ClosedError()
    // A count suffices. Even a join inside work sees this child, and no result is retained.
    this.#pending++
    let child: Promise<Awaited<T>>
    try {
      child = Promise.resolve(work(this.#context))
    } catch (error) {
      child = Promise.reject(error)
    }
    child.then(this.#finish, this.#fail)
    return child
  }

  readonly #fail = (reason: unknown): void => {
    this.#failure ??= { reason }
    this.cancel(reason)
    this.#finish()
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
      this.#failure ??= { reason: error }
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
      this.#failure ??= this.#scope?.cancellation
    } catch (error) {
      this.#failure = { reason: error }
    }
    try {
      this.#scope?.dispose()
    } catch (error) {
      this.#failure ??= { reason: error }
      if (this.#scope !== undefined) cancelAfterClockFailure(this.#scope, error)
    }
    this.#state = 'done'
    this.#drained?.set()
  }

  /** Closes membership forever. Interruption ends only this caller's wait. */
  async join(options?: WaitOptions): Promise<void> {
    if (this.#state === 'open') this.#state = 'closing'
    this.#complete()
    if (this.#state !== 'done' || options !== undefined) {
      const drained = (this.#drained ??= new AsyncSignal())
      if (this.#state === 'done') drained.set()
      await drained.wait(options)
    }
    if (this.#failure !== undefined) throw this.#failure.reason
  }
}

/** Runs a scope and returns its result only after every child finishes. */
export async function withTaskGroup<T>(
  work: (group: TaskGroup) => T,
  options?: WaitOptions,
): Promise<Awaited<T>> {
  const group = new TaskGroup(options)
  let result: Awaited<T>
  try {
    result = await work(group)
  } catch (error) {
    group.cancel(error)
    await group.join().catch(() => {})
    throw error
  }
  await group.join()
  return result
}
