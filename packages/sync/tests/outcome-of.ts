import { ClosedError } from '../src/index.js'

/** The rejection reason, `closed` for a closure, or `fulfilled`. */
export function outcomeOf(wait: Promise<unknown>): Promise<unknown> {
  return wait.then(
    () => 'fulfilled',
    (reason: unknown) => (ClosedError.is(reason) ? 'closed' : reason),
  )
}
