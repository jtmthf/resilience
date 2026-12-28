/**
 * Internals that the packages of this repository share. They are unsupported elsewhere and can
 * change in any release that is breaking for this package. See ADR 0022.
 */
export { isInterrupted, signalIfInterruptible } from './context-view.js'
export { reportLastOutcome } from './last-outcomes.js'
export { defineReaction, withReactionOf } from './reaction.js'
export type { Reaction, ReactionCall, Repetition } from './reaction.js'
