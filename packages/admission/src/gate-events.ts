import type { RejectionReason } from './admission-result.js'

/** The state at one moment. It does not follow later changes. */
export interface GateSnapshot {
  /** The most weight that the gate admits at once. */
  readonly concurrency: number
  /** What is left of it. A request that fits can still have to wait behind others. */
  readonly available: number
  /** Permits that have yet to be released, including those on their way to a caller that waited. */
  readonly active: number
  /** What those permits weigh together. */
  readonly activeWeight: number
  /** Requests that wait for capacity. */
  readonly waiting: number
  /** What those requests weigh together. */
  readonly waitingWeight: number
  readonly closed: boolean
}

export type GateTransitionType =
  | 'request.admitted'
  | 'request.waiting'
  | 'request.interrupted'
  | 'permit.released'
  | 'gate.closed'

/** One transition, with the state it left. */
export interface GateTransition extends GateSnapshot {
  readonly type: GateTransitionType
}

/** A refused request, whether or not it waited, with the state it left. */
export interface GateRejection extends GateSnapshot {
  readonly type: 'request.rejected'
  readonly reason: RejectionReason
}

export type GateEvent = GateTransition | GateRejection

export type GateEventHandler = (event: GateEvent) => void
