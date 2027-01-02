/**
 * Internals that the packages of this repository share. They are unsupported elsewhere and can
 * change in any release that is breaking for this package. See ADR 0022.
 */
export { parseDuration } from './duration-text.js'
export { systemInstant } from './instants.js'
export { systemMonotonicNanoseconds } from './system-clock.js'
export { startSystemTimer, systemDeadline } from './system-timers.js'
