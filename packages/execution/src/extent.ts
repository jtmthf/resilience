import {
  cancelLazily,
  createCancellationScope,
  ScopeDisposedError,
  type CancellationScope,
} from '@resilience/cancellation'
import { Deadline } from '@resilience/time'
import { interruption } from './interruption.js'
import type { Interrupted } from './outcome.js'

const createDisposalReason = (): unknown => new ScopeDisposedError()

/**
 * How far a request to stop reaches. Most executions finish without anything reading a
 * signal or asking them to stop, so the cancellation scope exists only once something needs
 * it. Until then only an enclosing extent can be interrupted.
 */
export class Extent {
  readonly #enclosing: Extent | undefined
  #cancellation: CancellationScope | undefined
  /** Whether more than one attempt can run here. Otherwise the one attempt needs no scope of its own. */
  readonly #isShared: boolean
  /** Creates the reason for closing. Present once closed. */
  #closed: (() => unknown) | undefined

  /** Supply a scope if this extent has limits of its own. */
  constructor(
    enclosing: Extent | undefined,
    {
      cancellation,
      isShared = true,
    }: { readonly cancellation?: CancellationScope | undefined; readonly isShared?: boolean } = {},
  ) {
    this.#enclosing = enclosing
    this.#cancellation = cancellation
    this.#isShared = isShared
  }

  get isClosed(): boolean {
    return this.#closed !== undefined
  }

  /** Whether this can close while the calls it made are still running. */
  protected get canCloseEarly(): boolean {
    return false
  }

  /** Whether anything could still interrupt work here. If not, waits need no signal. */
  get isInterruptible(): boolean {
    for (let extent: Extent | undefined = this.#self; extent; extent = extent.#enclosing) {
      if (extent.#cancellation !== undefined || extent.canCloseEarly) return true
    }
    return false
  }

  /** How work here was interrupted, if it was, enforcing a deadline whose timer is late. */
  get interrupted(): Interrupted | undefined {
    for (let extent: Extent | undefined = this.#self; extent; extent = extent.#enclosing) {
      if (extent.#cancellation !== undefined) return interruption(extent.#cancellation)
      if (extent.#closed !== undefined) return interruption(extent.cancellation)
    }
    return undefined
  }

  get deadline(): Deadline {
    for (let extent: Extent | undefined = this.#self; extent; extent = extent.#enclosing) {
      if (extent.#cancellation !== undefined) return extent.#cancellation.deadline
    }
    return Deadline.never
  }

  /** The cancellation scope, created on first use and already ended if this extent is. */
  get cancellation(): CancellationScope {
    if (this.#cancellation !== undefined) return this.#cancellation
    const enclosing = this.#enclosing
    if (enclosing && !enclosing.#isShared && !enclosing.isClosed && !this.isClosed) {
      return enclosing.cancellation
    }
    this.#cancellation = this.#createCancellation()
    return this.#cancellation
  }

  #createCancellation(): CancellationScope {
    for (let extent: Extent | undefined = this.#self; extent; extent = extent.#enclosing) {
      const createReason = extent.#closed
      if (createReason === undefined) continue
      // The enclosing scope can no longer have children, so repeat how it ended.
      const scope = createCancellationScope()
      const existing = extent.#cancellation
      cancelLazily(scope, existing ? (): unknown => existing.cancellation?.reason : createReason)
      scope.dispose()
      return scope
    }
    return createCancellationScope({ parent: this.#enclosing?.cancellation })
  }

  /** Ends the extent, interrupting anything still running in it. */
  close(createReason: () => unknown = createDisposalReason): void {
    if (this.#closed !== undefined) return
    const scope = this.#cancellation
    if (scope === undefined) {
      const earlier = this.#enclosing?.interrupted
      this.#closed = earlier ? (): unknown => earlier.error : createReason
      return
    }
    this.#closed = createReason
    if (createReason !== createDisposalReason) cancelLazily(scope, createReason)
    scope.dispose()
  }

  // A loop cannot start from `this` directly without aliasing it.
  get #self(): Extent {
    return this
  }
}
