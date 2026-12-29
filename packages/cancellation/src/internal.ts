/**
 * Internals that the packages of this repository share. They are unsupported elsewhere and can
 * change in any release that is breaking for this package. See ADR 0022.
 */
export {
  cancelAfterClockFailure,
  cancelLazily,
  whenCancelled,
  type CancellationListener,
} from './scope.js'
