import {
  createCancellationScope,
  DeadlineExceededError,
  ScopeDisposedError,
  type CancellationScope,
} from '@resilience/cancellation'
import { cancelLazily } from '@resilience/cancellation/internal'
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
  // An extent has its own scope, borrows one or has neither, but never both. Every invocation
  // and attempt has these fields, so they stay flat instead of allocating an object for each state.
  readonly #enclosing: Extent | undefined
  #cancellation: CancellationScope | undefined
  /** Whether more than one attempt can run here. Otherwise the one attempt can borrow the scope. */
  readonly #isShared: boolean
  /** Creates the reason for closing. Present once closed. */
  #closed: (() => unknown) | undefined
  /** The scope of the enclosing extent, once this one has handed it out as its own. */
  #borrowed: CancellationScope | undefined
  /** Whether the attempt that borrowed the scope ended it, rather than an interruption. */
  #isEndedByBorrower = false
  /** The timeout found after that, which the ended scope can no longer report. */
  #overdue: Interrupted | undefined
  /** Whether the scope was created after the extent ended, without the limits it once had. */
  #isReplacement = false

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

  /** Whether anything could interrupt this before it ends by itself. If not, its waits need no signal. */
  get isInterruptible(): boolean {
    return this.#cancellation !== undefined || this.#enclosing?.canStopCalls === true
  }

  /** Whether anything could stop the calls made from here, which includes ending before they do. */
  get canStopCalls(): boolean {
    return this.canCloseEarly || this.isInterruptible
  }

  /** How work here was interrupted, if it was, enforcing a deadline whose timer is late. */
  get interrupted(): Interrupted | undefined {
    for (let extent: Extent | undefined = this.#self; extent; extent = extent.#enclosing) {
      const scope = extent.#cancellation
      if (scope !== undefined) {
        if (!extent.#isEndedByBorrower) return interruption(scope)
        // Ending the scope early did not interrupt the call, but its limits still can.
        if (extent.#overdue === undefined && scope.deadline.hasExpired)
          extent.#overdue = { kind: 'timeout', error: new DeadlineExceededError() }
        if (extent.#overdue !== undefined) return extent.#overdue
        continue
      }
      if (extent.#closed !== undefined) return interruption(extent.cancellation)
    }
    return undefined
  }

  get deadline(): Deadline {
    for (let extent: Extent | undefined = this.#self; extent; extent = extent.#enclosing) {
      const scope = extent.#cancellation
      if (scope !== undefined && !extent.#isReplacement) return scope.deadline
    }
    return Deadline.never
  }

  /** The cancellation scope, created on first use and already ended if this extent is. */
  get cancellation(): CancellationScope {
    if (this.#cancellation !== undefined) return this.#cancellation
    const enclosing = this.#enclosing
    if (enclosing && !enclosing.#isShared && !enclosing.isClosed && !this.isClosed) {
      this.#borrowed = enclosing.cancellation
    }
    if (this.#borrowed !== undefined) return this.#borrowed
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
      this.#isReplacement = true
      return scope
    }
    return createCancellationScope({ parent: this.#enclosing?.cancellation })
  }

  /** Ends the extent, interrupting anything still running in it. */
  close(createReason: () => unknown = createDisposalReason): void {
    if (this.#closed !== undefined) return
    const scope = this.#cancellation
    if (this.#borrowed !== undefined) {
      this.#closed = createReason
      this.#enclosing?.endBorrowed()
      return
    }
    if (scope === undefined) {
      const earlier = this.#enclosing?.interrupted
      this.#closed = earlier ? (): unknown => earlier.error : createReason
      return
    }
    this.#closed = createReason
    if (createReason !== createDisposalReason) cancelLazily(scope, createReason)
    scope.dispose()
  }

  /** Whether the borrower of the scope has returned, so that its call is about to end. */
  get isEndedByBorrower(): boolean {
    return this.#isEndedByBorrower
  }

  /** Ends the scope for the attempt that borrowed it, whose signal must not outlive the attempt. */
  protected endBorrowed(): void {
    if (this.#cancellation === undefined || this.#cancellation.cancellation !== undefined) return
    this.#isEndedByBorrower = true
    this.#cancellation.dispose()
  }

  // A loop cannot start from `this` directly without aliasing it.
  get #self(): Extent {
    return this
  }
}
