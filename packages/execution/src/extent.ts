import {
  createCancellationScope,
  DeadlineExceededError,
  ScopeDisposedError,
  type CancellationScope,
} from '@resiliencejs/cancellation'
import { cancelLazily } from '@resiliencejs/cancellation/internal'
import { Deadline } from '@resiliencejs/time'
import { interruption } from './interruption.js'
import type { Interrupted } from './outcome.js'

const createDisposalReason = (): unknown => new ScopeDisposedError()

/** Lets the one attempt that runs in an extent use its scope, and end it, as its own. */
export interface Loan {
  /**
   * Creates a scope with the same limits, for the time between the end of the attempt and that
   * of the extent. Absent if only the deadline could interrupt the extent then.
   */
  readonly renew?: (() => CancellationScope) | undefined
}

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
  readonly #loan: Loan | undefined
  /** Creates the reason for closing. Present once closed. */
  #closed: (() => unknown) | undefined
  /** The scope of the enclosing extent, once this one has handed it out as its own. */
  #borrowed: CancellationScope | undefined
  /**
   * Set once the borrower has ended a scope that nothing had interrupted. A `renewed` scope then
   * reports interruptions.
   * Otherwise only the deadline can still cause one, which replaces `in-time` once found.
   */
  #afterLoan: 'renewed' | 'in-time' | Interrupted | undefined
  /** Whether the scope was created after the extent ended, without the limits it once had. */
  #isReplacement = false

  /** Supply a scope if this extent has limits of its own. */
  constructor(
    enclosing: Extent | undefined,
    {
      cancellation,
      loan,
    }: {
      readonly cancellation?: CancellationScope | undefined
      readonly loan?: Loan | undefined
    } = {},
  ) {
    this.#enclosing = enclosing
    this.#cancellation = cancellation
    this.#loan = loan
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
        if (extent.#afterLoan === undefined || extent.#afterLoan === 'renewed')
          return interruption(scope)
        // Its borrower ending the scope did not interrupt the call.
        if (extent.#afterLoan === 'in-time' && scope.deadline.hasExpired)
          extent.#afterLoan = { kind: 'timeout', error: new DeadlineExceededError() }
        if (extent.#afterLoan !== 'in-time') return extent.#afterLoan
        continue
      }
      if (extent.#closed !== undefined) return interruption(extent.cancellation)
    }
    return undefined
  }

  /** This and every extent around it, innermost first. */
  get path(): readonly Extent[] {
    const path: Extent[] = []
    for (let extent: Extent | undefined = this.#self; extent; extent = extent.#enclosing)
      path.push(extent)
    return path
  }

  get deadline(): Deadline {
    for (let extent: Extent | undefined = this.#self; extent; extent = extent.#enclosing) {
      const scope = extent.#cancellation
      if (scope !== undefined && !extent.#isReplacement) return scope.deadline
    }
    return Deadline.never
  }

  /**
   * Takes over the scope of the enclosing extent, for work that already has its signal. Closing
   * this extent then ends that scope.
   */
  borrowCancellation(): void {
    this.#resolveCancellation()
  }

  /** The cancellation scope, created on first use and already ended if this extent is. */
  get cancellation(): CancellationScope {
    return this.#resolveCancellation()
  }

  #resolveCancellation(): CancellationScope {
    if (this.#cancellation !== undefined) return this.#cancellation
    const enclosing = this.#enclosing
    if (enclosing && enclosing.#loan !== undefined && !enclosing.isClosed && !this.isClosed) {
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
      this.#enclosing?.endLoan()
      return
    }
    if (scope === undefined) {
      // Looking for an earlier interruption reads the clock, which can throw.
      this.#closed = createReason
      const earlier = this.#enclosing?.interrupted
      if (earlier) this.#closed = (): unknown => earlier.error
      return
    }
    this.#closed = createReason
    if (createReason !== createDisposalReason) cancelLazily(scope, createReason)
    scope.dispose()
  }

  /**
   * Whether the borrower ended the scope before anything interrupted it, so that the call it
   * made is about to end too.
   */
  get hasLoanEnded(): boolean {
    return this.#afterLoan !== undefined
  }

  /** Ends the scope for the attempt that borrowed it, whose signal must not outlive the attempt. */
  protected endLoan(): void {
    const scope = this.#cancellation
    if (scope === undefined) return
    try {
      // An interruption stands, but the scope still has to refuse children.
      if (scope.cancellation === undefined) {
        const renewed = this.#loan?.renew?.()
        this.#afterLoan = renewed ? 'renewed' : 'in-time'
        if (renewed) this.#cancellation = renewed
      }
    } catch {
      // The clock failed. Ending the scope must still not look like an interruption.
      this.#afterLoan = 'in-time'
    }
    scope.dispose()
  }

  // A loop cannot start from `this` directly without aliasing it.
  get #self(): Extent {
    return this
  }
}
