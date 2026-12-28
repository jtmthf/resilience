import { LeaseReleasedError } from './errors.js'
import type { AsyncDisposalHook } from './host-types.js'
import { Semaphore, type Permit } from './semaphore.js'

const issuer = Symbol()
const returned = Promise.resolve()
interface Loan<T> {
  readonly value: T
  readonly permit: Permit
  readonly owner: 'callback' | 'borrower'
  readonly restore: (loan: Loan<T>) => Promise<void>
  invalid: boolean
}
let issue: <T>(loan: Loan<T>) => Lease<T>
let finish: <T>(lease: Lease<T>) => Promise<void>

// Install the hook only on hosts with explicit resource management.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
// oxlint-disable-next-line no-unused-vars -- must match the class type parameter
export interface Lease<T> extends AsyncDisposalHook {}
export class Lease<T> {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  #held: Loan<T> | undefined

  private constructor(key: symbol, loan: Loan<T>) {
    if (key !== issuer) throw new TypeError('Only a resource pool can issue a lease')
    this.#held = loan
  }
  static {
    issue = <R>(loan: Loan<R>): Lease<R> => new Lease(issuer, loan)
    finish = (lease): Promise<void> => lease.#finish()
    if (typeof Symbol.asyncDispose === 'symbol') {
      Object.defineProperty(Lease.prototype, Symbol.asyncDispose, {
        value(this: Lease<unknown>): Promise<void> {
          return this.release()
        },
        configurable: true,
        writable: true,
      })
    }
  }
  get released(): boolean {
    return !this.#held
  }
  get value(): T {
    if (!this.#held) throw new LeaseReleasedError()
    return this.#held.value
  }
  /** Retire the resource on return. Access continues until release. */
  invalidate(): void {
    if (this.#held) this.#held.invalid = true
  }
  /** A callback's lease stays with the callback until it settles. */
  release(): Promise<void> {
    return this.#held?.owner === 'callback' ? returned : this.#finish()
  }
  #finish(): Promise<void> {
    const held = this.#held
    if (held) {
      this.#held = undefined
      return held.restore(held)
    }
    return returned
  }
}

export interface ResourcePoolOptions<T> {
  readonly max: number
  readonly destroy?: ((value: T) => void | PromiseLike<void>) | undefined
  readonly create: () => T | PromiseLike<T>
}

export class ResourcePool<T> {
  readonly #slots: Semaphore
  readonly #idle: { value: T }[] = []
  readonly #create: () => T | PromiseLike<T>

  readonly #destroy: ResourcePoolOptions<T>['destroy']
  readonly #failures: unknown[] = []

  constructor({ max, create, destroy }: ResourcePoolOptions<T>) {
    this.#slots = new Semaphore(max)
    if (typeof create !== 'function') throw new TypeError('Expected a resource factory')
    if (destroy !== undefined && typeof destroy !== 'function')
      throw new TypeError('Expected a destroy function')
    this.#destroy = destroy
    this.#create = create
  }

  /** Failed destructions still occupy their slots. */
  get destructionFailures(): readonly unknown[] {
    return this.#failures.slice()
  }

  acquire(): Promise<Lease<T>> {
    return this.#borrow('borrower')
  }

  async use<R>(work: (value: T, lease: Lease<T>) => R): Promise<Awaited<R>> {
    const lease = await this.#borrow('callback')
    try {
      return await work(lease.value, lease)
    } finally {
      await finish(lease)
    }
  }

  async #borrow(owner: Loan<T>['owner']): Promise<Lease<T>> {
    const permit = this.#slots.tryAcquire() ?? (await this.#slots.acquire())
    try {
      const idle = this.#idle.pop()
      const value = idle ? idle.value : await this.#create()
      return issue<T>({ value, permit, restore: this.#restore, owner, invalid: false })
    } catch (error) {
      permit.release()
      throw error
    }
  }

  readonly #restore = (loan: Loan<T>): Promise<void> => {
    if (loan.invalid) return this.#retire(loan)
    this.#idle.push(loan)
    loan.permit.release()
    return returned
  }

  async #retire({ value, permit }: Loan<T>): Promise<void> {
    try {
      if (this.#destroy) await this.#destroy(value)
      else if (hasAsyncDispose(value)) await value[Symbol.asyncDispose]()
      else if (hasDispose(value)) value[Symbol.dispose]()
      permit.release()
    } catch (error) {
      // A failed destruction might leave a live resource. Withhold its capacity.
      this.#failures.push(error)
    }
  }
}

function hasAsyncDispose(value: unknown): value is AsyncDisposable {
  return (
    typeof Symbol.asyncDispose === 'symbol' &&
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    Symbol.asyncDispose in value &&
    typeof value[Symbol.asyncDispose] === 'function'
  )
}

function hasDispose(value: unknown): value is Disposable {
  return (
    typeof Symbol.dispose === 'symbol' &&
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    Symbol.dispose in value &&
    typeof value[Symbol.dispose] === 'function'
  )
}
