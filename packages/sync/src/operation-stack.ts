/**
 * Runs operations that catch up waiters. Catching up can run abort listeners,
 * and a listener can request more operations on the same primitive. Those
 * finish, in order, before the interrupted operation resumes, exactly as if
 * the listener had called them directly. Keeping them here instead of on the
 * call stack stops them from nesting once per overdue waiter.
 */
export class OperationStack<T extends string | object> {
  readonly #advance: (operation: T) => boolean
  /** What listeners have requested since the operation in progress last advanced. */
  #requests: T[] | undefined

  /**
   * `advance` runs an operation and reports whether it finished. It returns
   * false to let the requests go first when {@link interrupted}, and is then
   * called again with the same operation.
   */
  constructor(advance: (operation: T) => boolean) {
    this.#advance = advance
  }

  /** Whether a listener has requested operations that the one in progress must let go first. */
  get interrupted(): boolean {
    return this.#requests !== undefined && this.#requests.length > 0
  }

  /** Runs an operation to its end, or leaves it to the run in progress if a listener requests it. */
  run(operation: T): void {
    if (this.#requests !== undefined) {
      this.#requests.push(operation)
      return
    }
    const requests: T[] = []
    this.#requests = requests
    try {
      const unfinished = [operation]
      for (let next = unfinished.at(-1); next !== undefined; next = unfinished.at(-1)) {
        if (this.#advance(next)) unfinished.pop()
        // The first request goes on top, so that it runs first.
        for (let last = requests.pop(); last !== undefined; last = requests.pop()) {
          unfinished.push(last)
        }
      }
    } finally {
      this.#requests = undefined
    }
  }

  /** Calls back in the middle of an operation, so that operations the callback runs end before it returns. */
  callBack<R>(callback: () => R): R {
    const requests = this.#requests
    this.#requests = undefined
    try {
      return callback()
    } finally {
      this.#requests = requests
    }
  }
}
