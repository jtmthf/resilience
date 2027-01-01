import type { Waiter } from '@resiliencejs/sync/internal'
import type { Search } from './search.js'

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
  readonly #afterwards: () => void
  #running = false
  /** The call that looks for a peer. Others cannot start to look during a delivery. */
  #search: Pick<Search<never>, 'close'> | undefined

  /**
   * `advance` takes one step, or returns false if there is none to take. `afterwards` does
   * what the steps left for when they are done.
   */
  constructor(advance: () => boolean, afterwards: () => void) {
    this.#advance = advance
    this.#afterwards = afterwards
  }

  /**
   * Takes steps until none is left. Each starts from the queue as it then is.
   * Those that `first` asks for wait until it is done.
   */
  run(first?: () => void): void {
    if (this.#running) {
      first?.()
      return
    }
    this.#running = true
    try {
      first?.()
      while (this.#advance());
    } finally {
      this.#running = false
    }
    this.#afterwards()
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

  /** Whether anyone in line could serve a call. Nobody can during a delivery. */
  canMeet(line: Line<unknown>): boolean {
    return !this.#running && line.first !== undefined
  }

  /** Ends the call that looks for a peer, if any, because the queue closed. */
  endSearch(): void {
    this.#search?.close()
  }

  /**
   * Finds the first caller in line that is sure to be served and exchanges a
   * value with it. For calls that have nobody ahead of them and
   * {@link canMeet} someone. Callers that listeners add meanwhile find no peer
   * and join their lines, so it ends with a run. They are ahead of this call if
   * it finds nobody and has to join as well.
   */
  meet<W extends { readonly waiter: Pick<Waiter, 'ended' | 'catchUp'> }>(
    line: Line<W>,
    search: Search<W>,
  ): W | undefined {
    this.#running = true
    this.#search = search
    let met: W | undefined
    try {
      while (met === undefined) {
        const wait = line.first
        if (wait === undefined) break
        wait.waiter.catchUp()
        if (search.catchUp()) break
        // Both can have run listeners, so only now is it certain whether the caller still waits.
        if (wait.waiter.ended) continue
        search.exchange(wait)
        met = wait
      }
    } finally {
      this.#running = false
      this.run()
      this.#search = undefined
    }
    return met
  }
}
