import type { NativeSignal } from './host-types.js'
import type { Resource } from './idle-resources.js'
import type { Borrower, Lease } from './lease.js'
import type { Linked } from './linked-queue.js'
import type { Waiter } from './waiter.js'

/** What a factory can use while it creates a resource. */
export interface CreateContext {
  /**
   * Aborts if the pool closes, or the caller expecting the creation is interrupted, while the
   * factory runs. A caller for whom another resource is already reserved no longer expects it.
   * The pool still takes any resource that the factory goes on to produce, so the resource itself
   * should not follow this signal.
   */
  readonly signal: NativeSignal
}

/** Unfinished work that can end with a resource to lend. */
export abstract class Supply<T> implements Linked<Supply<T>> {
  /**
   * The waiting caller that the work is meant for. Spare work has none until another caller needs
   * it. Settled work is for nobody, and so is abandoned work, because it might never settle. Any
   * resource that abandoned work still ends with goes to the first caller.
   */
  recipient: Request<T> | 'spare' | 'nobody' = 'spare'
  previous: Supply<T> | undefined
  next: Supply<T> | undefined

  /** Abandons the work, and tells it why if it can listen. */
  stop(_reason: unknown): void {
    this.recipient = 'nobody'
  }
}

/** An unfinished check of a recycled resource. It continues after its caller leaves. */
export class Validation<T> extends Supply<T> {
  readonly resource: Resource<T>

  constructor(resource: Resource<T>) {
    super()
    this.resource = resource
  }
}

/**
 * The first failure among the factory calls that one `warmup` started. A factory can keep its context
 * and so this, which must not hold the calls or their resources.
 */
export class Warmup {
  #failure: { readonly reason: unknown } | undefined

  /** Records a failure. Returns whether `finished` rejects with it, which it does only for the first. */
  fail(reason: unknown): boolean {
    if (this.#failure !== undefined) return false
    this.#failure = { reason }
    return true
  }

  /** Resolves once every call succeeds, or rejects with the first failure. */
  async finished(calls: readonly Promise<unknown>[]): Promise<void> {
    try {
      await Promise.all(calls)
    } catch (error) {
      // Calls that failed in the same turn can reach Promise.all in another order.
      throw this.#failure === undefined ? error : this.#failure.reason
    }
  }
}

/**
 * An unfinished factory call. Its recipient receives a failure. The failure of one told to stop
 * says nothing about any other caller.
 */
export class Creation<T> extends Supply<T> {
  #controller: AbortController | undefined
  readonly #warmup: Warmup | undefined

  constructor(warmup?: Warmup) {
    super()
    this.#warmup = warmup
  }

  /** Tells the `warmup` that started this call, if any. Returns whether it rejects with the failure. */
  failWarmup(reason: unknown): boolean {
    return this.#warmup?.fail(reason) === true
  }

  /** Created on first use, because many factories never read it. */
  get signal(): AbortSignal {
    this.#controller ??= new AbortController()
    return this.#controller.signal
  }

  override stop(reason: unknown): void {
    // Settlement or an earlier stop has already detached the creation.
    if (this.recipient === 'nobody') return
    super.stop(reason)
    this.#controller ??= new AbortController()
    this.#controller.abort(reason)
  }

  /** Calls the factory now and delivers its settlement. It settles in a later microtask. */
  start({
    create,
    created,
    failed,
  }: {
    readonly create: (context: CreateContext) => T | PromiseLike<T>
    readonly created: (value: T) => void
    readonly failed: (error: unknown) => void
  }): Promise<T> {
    let promise: Promise<T>
    try {
      promise = Promise.resolve(create(new CreationContext(this)))
    } catch (error) {
      promise = Promise.reject(error)
    }
    promise.then(created, failed)
    return promise
  }

  /** Whether a failure only passes on this creation's cancellation, such as an abort error. */
  isCancellation(error: unknown): boolean {
    const signal = this.#controller?.signal
    if (signal?.aborted !== true) return false
    return error === signal.reason || (error instanceof Error && error.name === 'AbortError')
  }
}

/**
 * A class rather than an object literal, because the getters of a literal, with all that they
 * captured, stay in memory until V8 runs a full collection. That would keep every finished
 * creation until then.
 */
class CreationContext implements CreateContext {
  readonly #creation: Pick<CreateContext, 'signal'>

  constructor(creation: Pick<CreateContext, 'signal'>) {
    this.#creation = creation
  }

  get signal(): NativeSignal {
    return this.#creation.signal
  }
}

/** A caller whose acquisition is pending. */
export interface Request<T> extends Linked<Request<T>> {
  readonly waiter: Pick<Waiter<never>, 'catchUp' | 'reject' | 'release'>
  /** Ends the wait by giving the caller the lease. */
  readonly fulfill: (lease: Lease<T>) => void
  readonly borrower: Borrower
  /** The work meant for the caller, or the resource reserved for it. */
  supply: Supply<T> | Resource<T> | undefined
}
