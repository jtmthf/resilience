import { ScopeDisposedError, type CancellationSource } from '@resiliencejs/cancellation'
import { whenCancelled } from '@resiliencejs/cancellation/internal'
import { Extent } from './extent.js'
import type { ExecutionHandle } from './handle.js'
import type { ScopeSubject } from './identity.js'
import type { LifecyclePublisher } from './observation.js'
import type { ExecutionResources } from './resources.js'

export type Tracked = Pick<ExecutionHandle<unknown>, 'outstandingWork' | 'quiescence'>
type Cleanup = () => void | PromiseLike<void>
type Interrupt = (reason: unknown) => void | PromiseLike<void>

/** What a scope needs from the operation that it belongs to. */
export interface ScopeServices {
  readonly publisher: Pick<LifecyclePublisher, 'scopeCancelled'> | undefined
  /** Child operations that have yet to finish. */
  readonly children: Set<Tracked>
  readonly isSettled: boolean
  rootOpened(scope: ExecutionScope): void
  rootReturned(): void
  /** Called once the outermost scope has finished its cleanup. */
  rootReleased(): void
  cleanupFailed(subject: ScopeSubject, error: unknown): void
}

/** The lifetime of a policy invocation or an attempt, with the work and resources it owns. */
export abstract class ExecutionScope<
  Services extends ScopeServices = ScopeServices,
> extends Extent {
  readonly services: Services
  /** The scope that waits for this one. Absent for the outermost. */
  readonly #owner: ExecutionScope | undefined
  #cleanup: Cleanup[] | undefined
  #interrupts: Interrupt[] | undefined
  #isWatching = false
  /** Nested scopes, child operations and interrupts that have yet to finish. */
  #unfinished = 0
  #hasReturned = false

  constructor(
    extent: Extent,
    { services, owner }: { services: Services; owner: ExecutionScope | undefined },
  ) {
    super(extent)
    this.services = services
    this.#owner = owner
  }

  /** A context reads its scope from a source, which is usually the scope itself. */
  get scope(): this {
    return this
  }

  abstract get subject(): ScopeSubject

  /** Call once the invocation or attempt begins, from when the owner must wait for it. */
  protected open(): void {
    const { services } = this
    if (this.#owner === undefined) services.rootOpened(this)
    else this.#owner.#unfinished++
    // Observers learn which scopes a cancellation reached, so each needs one from the start.
    if (services.publisher !== undefined) this.#watch()
  }

  /** Call once the invocation or attempt returns. Cleanup follows everything that it owns. */
  protected returned(): void {
    this.#hasReturned = true
    if (this.#owner === undefined) this.services.rootReturned()
    else this.#releaseWhenDone()
  }

  /** Releases the outermost scope, which also waits for the operation to settle. */
  release(): void {
    this.#releaseWhenDone()
  }

  #releaseWhenDone(): void {
    if (this.#unfinished !== 0 || !this.#hasReturned) return
    if (this.#cleanup === undefined) this.#finish()
    else void this.#runCleanup(this.#cleanup)
  }

  async #runCleanup(cleanup: Cleanup[]): Promise<void> {
    // Finish reporting how the scope ended before application code runs.
    await Promise.resolve()
    while (cleanup.length) {
      try {
        await cleanup.pop()?.()
      } catch (error) {
        this.#failed(error)
      }
    }
    this.#finish()
  }

  #finish(): void {
    if (this.#owner === undefined) this.services.rootReleased()
    else this.#owner.#oneFinished()
  }

  #oneFinished(): void {
    this.#unfinished--
    // The outermost scope is released only after settlement, which checks for itself.
    if (this.#owner !== undefined || this.services.isSettled) this.#releaseWhenDone()
  }

  attach(child: Tracked): void {
    const { children } = this.services
    this.#unfinished++
    children.add(child)
    void child.quiescence.then(() => {
      children.delete(child)
      this.#oneFinished()
    })
  }

  use<T extends Parameters<ExecutionResources['use']>[0]>(resource: T): T {
    const dispose: { iterator: symbol; asyncDispose?: symbol; dispose?: symbol } = Symbol
    if (dispose.asyncDispose === undefined || dispose.dispose === undefined)
      throw new TypeError('Missing disposal symbols')
    const asyncMethod: unknown = Reflect.get(resource, dispose.asyncDispose)
    const method: unknown = asyncMethod ?? Reflect.get(resource, dispose.dispose)
    if (typeof method !== 'function') throw new TypeError('Expected a disposable resource')
    this.defer(async () => {
      const result: unknown = Reflect.apply(method, resource, [])
      if (typeof asyncMethod === 'function') await result
    })
    return resource
  }

  defer(cleanup: Cleanup): void {
    if (this.isClosed) throw new ScopeDisposedError()
    this.#cleanup ??= []
    this.#cleanup.push(cleanup)
  }

  onCancel(interrupt: Interrupt): void {
    if (this.isClosed) throw new ScopeDisposedError()
    const request = this.cancellation.cancellation
    if (request) {
      this.#interrupt(interrupt, request.reason)
      return
    }
    this.#interrupts ??= []
    this.#interrupts.push(interrupt)
    this.#watch()
  }

  #watch(): void {
    if (this.#isWatching) return
    this.#isWatching = true
    whenCancelled(this.cancellation, (source) => this.#cancelled(source))
  }

  #cancelled(source: CancellationSource): void {
    // Closing cancels the scope too, but nothing is left to interrupt or report.
    if (this.isClosed) return
    this.services.publisher?.scopeCancelled(source, this.subject)
    const interrupts = this.#interrupts
    if (interrupts === undefined) return
    this.#interrupts = undefined
    const reason = this.cancellation.cancellation?.reason
    for (const callback of interrupts) this.#interrupt(callback, reason)
  }

  #interrupt(callback: Interrupt, reason: unknown): void {
    try {
      const result: unknown = callback(reason)
      if (result === undefined) return
      this.#unfinished++
      void Promise.resolve(result)
        .then(
          () => {},
          (error: unknown) => this.#failed(error),
        )
        .then(() => this.#oneFinished())
    } catch (error) {
      this.#failed(error)
    }
  }

  #failed(error: unknown): void {
    this.services.cleanupFailed(this.subject, error)
  }
}
