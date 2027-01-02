/** A `stop` or `cancel` that threw or returned a promise that rejected. */
export interface ShutdownFailure<Name extends string = string> {
  readonly component: Name
  readonly during: 'stop' | 'cancel'
  readonly error: unknown
}

/** Every component has stopped, although some can have failed while they did. */
export interface CompleteShutdownReport<Name extends string = string> {
  readonly kind: 'complete'
  /** In the order they happened. */
  readonly failures: readonly ShutdownFailure<Name>[]
}

/** The budgets ran out first. The shutdown goes on, but this report does not follow it. */
export interface IncompleteShutdownReport<Name extends string = string> {
  readonly kind: 'incomplete'
  /** Components that have yet to finish. Whatever they use is still open. */
  readonly stopping: readonly Name[]
  /** Components of later stages, which are only asked to stop once those have finished. */
  readonly waiting: readonly Name[]
  /** In the order they happened. */
  readonly failures: readonly ShutdownFailure<Name>[]
}

export type ShutdownReport<Name extends string = string> =
  | CompleteShutdownReport<Name>
  | IncompleteShutdownReport<Name>

/**
 * - `ready`: has yet to begin.
 * - `stopping`: components can finish what they are doing.
 * - `cancelling`: the grace period is over, and components were asked to cancel.
 * - `incomplete`: both budgets are over and callers have their report, but components are still stopping.
 * - `complete`: every component has stopped.
 */
export type ShutdownState = 'ready' | 'stopping' | 'cancelling' | 'incomplete' | 'complete'

/** The progress at one moment. It does not follow later changes. */
export interface ShutdownSnapshot<Name extends string = string> {
  readonly state: ShutdownState
  /** Components that were asked to stop and have yet to finish. */
  readonly stopping: readonly Name[]
  /** Components that have yet to be asked. */
  readonly waiting: readonly Name[]
  readonly failures: readonly ShutdownFailure<Name>[]
}

/** One transition of a shutdown or of one of its components. */
export type ShutdownEvent<Name extends string = string> =
  | { readonly type: 'shutdown.started' }
  | { readonly type: 'shutdown.cancelling' }
  | { readonly type: 'shutdown.incomplete'; readonly report: IncompleteShutdownReport<Name> }
  | { readonly type: 'shutdown.completed'; readonly report: CompleteShutdownReport<Name> }
  | { readonly type: 'component.stopping' | 'component.stopped'; readonly component: Name }
  | ({ readonly type: 'component.failed' } & ShutdownFailure<Name>)
  /** The time to cancel could not be measured, so the callers received their report at once. */
  | { readonly type: 'timer.failed'; readonly error: unknown }

export type ShutdownEventHandler<Name extends string = string> = (
  event: ShutdownEvent<Name>,
) => void
