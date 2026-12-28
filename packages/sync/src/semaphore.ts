import { ClosedError } from './errors.js'
import type { DisposalHook } from './host-types.js'

const issuer = Symbol()
let issue: (restore: () => void) => Permit

// The static block installs this hook on the prototype before any permit can be issued.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
export interface Permit extends DisposalHook {}

/** Ownership of one unit of semaphore capacity. */
export class Permit {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  #restore: (() => void) | undefined

  private constructor(key: symbol, restore: () => void) {
    if (key !== issuer) throw new TypeError('Only a semaphore can issue a permit')
    this.#restore = restore
  }

  static {
    if ('dispose' in Symbol && typeof Symbol.dispose === 'symbol') {
      Object.defineProperty(Permit.prototype, Symbol.dispose, {
        configurable: true,
        writable: true,
        value(this: Permit): void {
          this.release()
        },
      })
    }
    issue = (restore: () => void): Permit => new Permit(issuer, restore)
  }

  get released(): boolean {
    return this.#restore === undefined
  }

  release(): boolean {
    const restore = this.#restore
    if (!restore) return false
    this.#restore = undefined
    restore()
    return true
  }
}

export class Semaphore {
  #closed = false

  get closed(): boolean {
    return this.#closed
  }

  close(): void {
    this.#closed = true
  }

  get inUse(): number {
    return this.#inUse
  }

  readonly #capacity: number
  #inUse = 0

  constructor(capacity: number) {
    if (typeof capacity !== 'number') throw new TypeError('Capacity must be a number')
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError('Capacity must be a positive safe integer')
    }
    this.#capacity = capacity
  }

  get capacity(): number {
    return this.#capacity
  }

  get available(): number {
    return this.#capacity - this.#inUse
  }

  readonly #restore = (): void => {
    this.#inUse--
  }

  tryAcquire(): Permit | undefined {
    if (this.#closed) throw new ClosedError('The semaphore is closed')
    if (this.available === 0) return undefined
    this.#inUse++
    return issue(this.#restore)
  }

  #take(): Permit {
    const permit = this.tryAcquire()
    if (!permit) throw new Error('Waiting for capacity is not supported')
    return permit
  }

  acquire(): Promise<Permit> {
    try {
      return Promise.resolve(this.#take())
    } catch (error) {
      return Promise.reject(error)
    }
  }

  async run<T>(work: () => T): Promise<Awaited<T>> {
    const permit = this.#take()
    try {
      return await work()
    } finally {
      permit.release()
    }
  }
}
