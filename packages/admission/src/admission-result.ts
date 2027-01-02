import type { Permit } from '@resiliencejs/sync'

/**
 * Why a gate refused a request. Nothing ran and the caller holds no capacity.
 *
 * - `capacity`: it does not fit now or others are ahead, and it does not wait.
 * - `queue-full`: it would have to wait, but this `limit` of `maxWaiting` leaves no room.
 * - `weight-exceeded`: it weighs more than the `concurrency`, so it can never fit.
 * - `wait-expired`: its `maxWait` passed first, or is zero and it was not admitted at once.
 * - `closed`: the gate admits nobody any more.
 */
export type RejectionReason =
  | { readonly kind: 'capacity' }
  | { readonly kind: 'queue-full'; readonly limit: 'count' | 'weight' }
  | { readonly kind: 'weight-exceeded' }
  | { readonly kind: 'wait-expired' }
  | { readonly kind: 'closed' }

/** The caller owns the permit and has to release it once its work has stopped. */
export interface Admitted {
  readonly kind: 'admitted'
  readonly permit: Permit
}

export interface AdmissionRejection {
  readonly kind: 'rejected'
  readonly reason: RejectionReason
}

export type AdmissionResult = Admitted | AdmissionRejection

function rejection(reason: RejectionReason): AdmissionRejection {
  return Object.freeze({ kind: 'rejected', reason: Object.freeze(reason) })
}

export const NO_CAPACITY: AdmissionRejection = rejection({ kind: 'capacity' })
export const TOO_MANY_WAITING: AdmissionRejection = rejection({
  kind: 'queue-full',
  limit: 'count',
})
export const TOO_MUCH_WAITING: AdmissionRejection = rejection({
  kind: 'queue-full',
  limit: 'weight',
})
export const WEIGHT_EXCEEDED: AdmissionRejection = rejection({ kind: 'weight-exceeded' })
export const WAIT_EXPIRED: AdmissionRejection = rejection({ kind: 'wait-expired' })
export const GATE_CLOSED: AdmissionRejection = rejection({ kind: 'closed' })
