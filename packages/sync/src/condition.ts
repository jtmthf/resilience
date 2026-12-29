import { ClosedError } from './errors.js'
import type { DisposalHook } from './host-types.js'
import { interruptionOf, nothing, Waiter, type WaitOptions } from './waiter.js'

type Predicate = () => boolean

interface Entry {
  readonly generation: number
  checking: boolean
  readonly waiter: Waiter
  readonly predicate: Predicate | undefined
  previous: Entry | undefined
  next: Entry | undefined
}

function eligible(predicate: Predicate): boolean {
  const result = predicate()
  if (typeof result !== 'boolean') throw new TypeError('Expected a synchronous boolean predicate')
  return result
}

// The static block installs the disposal hook even for consumers without its declarations.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
export interface Condition extends DisposalHook {}

/** Transient notifications of shared state changes, without a mutex. */
export class Condition {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  static {
    if (typeof Symbol.dispose === 'symbol') {
      this.prototype[Symbol.dispose] = function dispose(this: Condition): void {
        this.close()
      }
    }
  }

  #generation = 0
  #closed = false
  /**
   * A scan that wakes waiters. Only the scan serves notifications: one from
   * the listener of a waiter it catches up waits for a turn of its own,
   * instead of restarting the scan once per listener, until the stack
   * overflows.
   */
  #notifying = false
  /** A closure that is catching up, which a listener's closure must not restart. */
  #closing = false
  /** Notifications that listeners requested, which the scan in progress serves in turn. */
  readonly #notifications: ('one' | 'all')[] = []
  #first: Entry | undefined
  #last: Entry | undefined

  /** Wait for a notification made after this call. */
  wait(options?: WaitOptions): Promise<void> {
    return this.#wait(undefined, options)
  }

  /** Check immediately, then on notifications until the predicate returns true. */
  waitUntil(predicate: Predicate, options?: WaitOptions): Promise<void> {
    if (typeof predicate !== 'function')
      return Promise.reject(new TypeError('Expected a predicate'))
    return this.#wait(predicate, options)
  }

  #checkOpen(options: WaitOptions | undefined): void {
    const interruption = interruptionOf(options)
    if (interruption) throw interruption.reason
    if (this.#closed) throw new ClosedError()
  }

  #wait(predicate: Predicate | undefined, options: WaitOptions | undefined): Promise<void> {
    try {
      this.#checkOpen(options)
      if (predicate) {
        let ready: boolean
        try {
          ready = eligible(predicate)
        } finally {
          this.#checkOpen(options)
        }
        if (ready) return Promise.resolve()
      }
      // An interruption during construction has no queue entry to remove yet.
      let entry: Entry | undefined = undefined
      const waiter = new Waiter(options, () => {
        if (entry) this.#remove(entry)
      })
      if (waiter.ended) return waiter.promise
      if (this.#closed) {
        waiter.reject(new ClosedError())
        waiter.release()
        return waiter.promise
      }
      entry = {
        generation: this.#generation,
        checking: false,
        waiter,
        predicate,
        previous: this.#last,
        next: undefined,
      }
      if (this.#last) this.#last.next = entry
      else this.#first = entry
      this.#last = entry
      return waiter.promise
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /** Reject pending and future waits. */
  close(): void {
    if (this.#closed) return
    if (this.#closing) return
    this.#closing = true
    try {
      // A notification that the listener of an overdue waiter makes still wakes the
      // waiters it reaches, as the nested scan it replaces did.
      for (let entry = this.#first; entry; entry = entry.next) entry.waiter.catchUp()
      this.#closed = true
      const head = this.#first
      this.#first = this.#last = undefined
      if (!head) return
      const error = new ClosedError()
      for (let entry: Entry | undefined = head; entry; entry = entry.next)
        entry.waiter.reject(error)
      for (let entry: Entry | undefined = head; entry; entry = entry.next) entry.waiter.release()
    } finally {
      this.#closing = false
    }
  }

  #remove(entry: Entry): void {
    if (entry.previous) entry.previous.next = entry.next
    else this.#first = entry.next
    if (entry.next) entry.next.previous = entry.previous
    else this.#last = entry.previous
  }

  /** Wake the oldest eligible waiter, continuing past predicate failures. */
  notifyOne(): void {
    this.#notify('one')
  }

  /** Wake every eligible current waiter. */
  notifyAll(): void {
    this.#notify('all')
  }

  #notify(count: 'one' | 'all'): void {
    if (this.#closed) return
    if (this.#notifying) {
      // The scan in progress serves the notification in a turn of its own, as the
      // nested scan it replaces did, instead of restarting once per listener.
      this.#notifications.push(count)
      return
    }
    this.#notifying = true
    try {
      // A scan that woke nobody and saw nobody register cannot serve a request either.
      let reaching = this.#scan(count)
      while (reaching) {
        const next = this.#notifications.shift()
        if (next === undefined) break
        reaching = this.#scan(next)
      }
    } finally {
      this.#notifying = false
      // A notification that no scan served had nobody left to wake.
      this.#notifications.length = 0
    }
  }

  /**
   * Scans the current waits once, waking the eligible ones the count reaches.
   * Predicates and cancellation listeners may register new waits during the
   * scan, which only a later scan reaches. Returns whether the scan woke a
   * waiter or another registered, so that a requested notification which could
   * still reach someone takes its turn.
   */
  #scan(count: 'one' | 'all'): boolean {
    let woke = false
    const last = this.#last
    const generation = this.#generation++
    for (let entry = this.#first; entry && entry.generation <= generation; entry = entry.next) {
      if (entry.checking || entry.waiter.catchUp()) continue
      try {
        if (entry.predicate) {
          entry.checking = true
          const ready = eligible(entry.predicate)
          if (entry.waiter.catchUp() || !ready) continue
        }
      } catch (error) {
        if (entry.waiter.catchUp()) continue
        this.#remove(entry)
        entry.waiter.reject(error)
        entry.waiter.release()
        continue
      } finally {
        entry.checking = false
      }
      this.#remove(entry)
      entry.waiter.resolve(nothing)
      entry.waiter.release()
      woke = true
      if (count === 'one') return true
    }
    return woke || this.#last !== last
  }
}
