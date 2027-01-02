/**
 * - `open`: accepts participants.
 * - `draining`: accepts none and waits for those that are left.
 * - `drained`: accepts none and has none. It can still be resumed.
 * - `closing`: like `draining`, but permanent.
 * - `closed`: like `drained`, but permanent.
 */
export type DrainState = 'open' | 'draining' | 'drained' | 'closing' | 'closed'

/** The state at one moment. It does not follow later changes. */
export interface DrainSnapshot {
  readonly state: DrainState
  /** Registrations that have yet to be released. */
  readonly participants: number
  /** The number of the latest drain cycle, as in its `DrainResult`. Zero before the first. */
  readonly cycle: number
}

export type DrainEventType =
  | 'participant.registered'
  | 'participant.released'
  | 'drain.started'
  | 'drain.completed'
  | 'controller.resumed'
  | 'controller.closed'

/** One transition, with the state it left. Transitions that happen at once share that state. */
export interface DrainEvent extends DrainSnapshot {
  readonly type: DrainEventType
}

export type DrainEventHandler = (event: DrainEvent) => void
