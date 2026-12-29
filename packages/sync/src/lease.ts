import { LeaseReleasedError } from './errors.js'
import type { AsyncDisposalHook } from './host-types.js'

const issuer = Symbol()
const settled = Promise.resolve()

/** A resource that occupies one slot of its pool, from creation through destruction. */
export interface Resource<T> {
  readonly value: T
  invalid: boolean
}

export type Borrower = 'callback' | 'caller'

interface Loan<T> {
  readonly resource: Resource<T>
  readonly borrower: Borrower
  readonly restore: (resource: Resource<T>) => Promise<void>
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
    return this.#held.resource.value
  }
  /** Retire the resource on return. Access continues until release. */
  invalidate(): void {
    if (this.#held) this.#held.resource.invalid = true
  }
  /** A callback's lease stays with the callback until it settles. */
  release(): Promise<void> {
    return this.#held?.borrower === 'callback' ? settled : this.#finish()
  }
  #finish(): Promise<void> {
    const held = this.#held
    if (!held) return settled
    this.#held = undefined
    return held.restore(held.resource)
  }
}

/** Only a pool may issue a lease, so the package does not export this. */
export function issueLease<T>(loan: Loan<T>): Lease<T> {
  return issue(loan)
}

/** Holds a lease until the work settles. Work that throws synchronously rejects. */
export async function hold<T, R>(
  lease: Lease<T>,
  work: (value: T, lease: Lease<T>) => R,
): Promise<Awaited<R>> {
  try {
    return await work(lease.value, lease)
  } finally {
    await finish(lease)
  }
}
