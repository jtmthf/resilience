import { ClosedError } from './errors.js'
import { nothing, type Waiter } from './waiter.js'

interface Group<State, Waiters> {
  readonly current: () => Waiters
  readonly detach: (state: State) => Waiters | undefined
  readonly values: (waiters: Waiters) => Iterable<Waiter>
}

/**
 * Runs operations that catch up waiters. Catching up can run abort listeners,
 * and a listener can request more operations on the same primitive. Those
 * finish, in order, before the interrupted operation resumes, exactly as if
 * the listener had called them directly. Keeping them here instead of on the
 * call stack stops them from nesting once per overdue waiter.
 */
export class OperationStack<T extends string | object> {
  readonly #advance: (operation: T) => boolean
  #running = false
  /**
   * What listeners have requested since the operation in progress last advanced. Only set while
   * running, and only once there is a request, because most operations meet none.
   */
  #requests: T[] | undefined

  /**
   * `advance` runs an operation and reports whether it finished. It returns
   * false to let the requests go first, only when {@link interrupted}, and is then
   * called again with the same operation.
   */
  constructor(advance: (operation: T) => boolean) {
    this.#advance = advance
  }

  /** Whether a listener has requested operations that the one in progress must let go first. */
  get interrupted(): boolean {
    return this.#requests !== undefined
  }

  /**
   * A listener can change the live group, so detach only after an uninterrupted pass.
   * Releasing a subscription can interrupt a peer. Fix every outcome before releasing any.
   */
  endAll<State extends 'set' | 'closed', Waiters>(
    state: State,
    group: Group<State, Waiters>,
  ): boolean {
    for (const waiter of group.values(group.current())) {
      waiter.catchUp()
      if (this.interrupted) return false
    }
    const detached = group.detach(state)
    if (detached === undefined) return true
    const error = state === 'closed' ? new ClosedError() : undefined
    for (const waiter of group.values(detached)) {
      if (error === undefined) waiter.resolve(nothing)
      else waiter.reject(error)
    }
    for (const waiter of group.values(detached)) waiter.release()
    return true
  }

  /** Runs an operation to its end, or leaves it to the run in progress if a listener requests it. */
  run(operation: T): void {
    if (this.#running) {
      this.#requests ??= []
      this.#requests.push(operation)
      return
    }
    this.#running = true
    try {
      const finished = this.#advance(operation)
      if (this.interrupted) this.#serve(finished ? [] : [operation])
    } finally {
      this.#running = false
      this.#requests = undefined
    }
  }

  /** Runs what listeners requested, then the operations that they interrupted, latest first. */
  #serve(unfinished: T[]): void {
    for (;;) {
      // The first request goes on top, so that it runs first.
      for (const request of this.#takeRequests().toReversed()) unfinished.push(request)
      const next = unfinished.at(-1)
      if (next === undefined) return
      if (this.#advance(next)) unfinished.pop()
    }
  }

  #takeRequests(): readonly T[] {
    const requests = this.#requests ?? []
    this.#requests = undefined
    return requests
  }

  /**
   * Pauses the operation in progress for a callback, so that operations the
   * callback runs end before it returns. The caller must pass the result to
   * {@link resume}, even if the callback throws.
   */
  pause(): T[] | undefined {
    const requests = this.#requests
    this.#running = false
    this.#requests = undefined
    return requests
  }

  resume(requests: T[] | undefined): void {
    this.#running = true
    this.#requests = requests
  }
}
