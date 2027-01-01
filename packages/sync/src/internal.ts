/**
 * Internals that the packages of this repository share. They are unsupported elsewhere and can
 * change in any release that is breaking for this package. See ADR 0022.
 */
export { checkInteger } from './check-integer.js'
export type { DisposalHook } from './host-types.js'
export { LinkedQueue, type Linked } from './linked-queue.js'
export { interruptionOf, Waiter, type LimitedWaitOptions, type WaitLimit } from './waiter.js'
