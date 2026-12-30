import { ClosedError } from './errors.js'
import type { DisposalHook } from './host-types.js'
import { OperationStack } from './operation-stack.js'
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

/** A notification that wakes the waits registered before it, and how far it has got. */
interface Scan {
  readonly count: 'one' | 'all'
  readonly generation: number
  /** The next wait to examine, or `first` before the scan starts. */
  next: Entry | 'first' | undefined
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
  /** Listeners that run while waits end can use the condition, so closing and notifying go through here. */
  readonly #operations = new OperationStack<Scan | 'close'>((operation) =>
    operation === 'close' ? this.#end() : this.#scan(operation),
  )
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
    this.#operations.run('close')
  }

  /** Closes the condition, or returns false if operations that listeners requested must go first. */
  #end(): boolean {
    for (let entry = this.#first; entry; entry = entry.next) {
      entry.waiter.catchUp()
      if (this.#operations.interrupted) return false
    }
    if (this.#closed) return true
    this.#closed = true
    const head = this.#first
    this.#first = this.#last = undefined
    if (!head) return true
    const error = new ClosedError()
    for (let entry: Entry | undefined = head; entry; entry = entry.next) entry.waiter.reject(error)
    for (let entry: Entry | undefined = head; entry; entry = entry.next) entry.waiter.release()
    return true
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
    // Predicates and cancellation listeners may register new waits during the scan.
    this.#operations.run({ count, generation: this.#generation++, next: 'first' })
  }

  /** Wakes the waits that a scan reaches, or returns false if operations that listeners requested must go first. */
  #scan(scan: Scan): boolean {
    const { generation } = scan
    let entry = scan.next === 'first' ? this.#first : scan.next
    for (; entry && entry.generation <= generation; entry = entry.next) {
      if (this.#operations.interrupted) {
        scan.next = entry
        return false
      }
      if (entry.checking || entry.waiter.catchUp()) continue
      const { predicate } = entry
      if (predicate) {
        // Every notification runs this for each predicate, so the outcome is not wrapped in an object.
        let ready = false
        let failure: { readonly reason: unknown } | undefined
        entry.checking = true
        const requests = this.#operations.pause()
        try {
          ready = eligible(predicate)
        } catch (error) {
          failure = { reason: error }
        }
        this.#operations.resume(requests)
        const ended = entry.waiter.catchUp()
        entry.checking = false
        if (ended) continue
        if (failure) {
          this.#remove(entry)
          entry.waiter.reject(failure.reason)
          entry.waiter.release()
          continue
        }
        if (!ready) continue
      }
      this.#remove(entry)
      entry.waiter.resolve(nothing)
      entry.waiter.release()
      if (scan.count === 'one') return true
    }
    return true
  }
}
