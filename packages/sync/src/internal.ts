/**
 * Internals that the packages of this repository share. They are unsupported elsewhere and can
 * change in any release that is breaking for this package. See ADR 0022.
 */
export type { DisposalHook } from './host-types.js'
export { LinkedQueue, type Linked } from './linked-queue.js'
export { interruptionOf, Waiter } from './waiter.js'
