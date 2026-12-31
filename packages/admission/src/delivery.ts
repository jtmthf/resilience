import type { Waiter } from '@resiliencejs/sync/internal'

interface Line<W> {
  readonly first: W | undefined
}

/**
 * Keeps the handoffs of one queue from nesting. Before a caller is served, it
 * has to catch up with its interruptions, whose listeners can use the queue.
 * Calls that they make leave their handoffs to the one in progress.
 */
export class Delivery {
  readonly #advance: () => boolean
  #running = false

  /** `advance` takes one step, or returns false if there is none to take. */
  constructor(advance: () => boolean) {
    this.#advance = advance
  }

  /** Takes steps until none is left. Each starts from the queue as it then is. */
  run(): void {
    if (this.#running) return
    this.#running = true
    try {
      while (this.#advance());
    } finally {
      this.#running = false
    }
  }

  /** Takes no steps until {@link resume} receives what this returns. */
  pause(): boolean {
    const running = this.#running
    this.#running = true
    return running
  }

  /** Allows steps again. The caller has to run the loop afterwards. */
  resume(wasRunning: boolean): void {
    this.#running = wasRunning
  }

  /**
   * Finds the first caller in line that is sure to be served and exchanges a
   * value with it. For calls that have nobody ahead of them. Callers that
   * listeners add meanwhile find no peer and join their lines, so it ends with a
   * run. They are ahead of this call if it finds nobody and has to join as well.
   *
   * `isOver` tells whether a listener ended the call itself. It can run others.
   */
  meet<W extends { readonly waiter: Pick<Waiter, 'ended' | 'catchUp'> }>(
    line: Line<W>,
    call: { readonly isOver: () => boolean; readonly exchange: (wait: W) => void },
  ): W | undefined {
    if (this.#running) return undefined
    this.#running = true
    try {
      for (;;) {
        const wait = line.first
        if (wait === undefined) return undefined
        wait.waiter.catchUp()
        if (call.isOver()) return undefined
        // Both can have run listeners, so only now is it certain whether the caller still waits.
        if (wait.waiter.ended) continue
        call.exchange(wait)
        return wait
      }
    } finally {
      this.#running = false
      this.run()
    }
  }
}
