import { hasIdentifier, identify } from './error-identity.js'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const RESILIENCE_ERROR = Symbol.for('@resiliencejs/ResilienceError')

/**
 * The common base of the errors that cancellation and the packages built on it
 * create, each with a stable `code`.
 *
 * Every error class has a static `is` guard that also recognizes its subclasses
 * and compatible errors from other installed copies, which `instanceof` misses.
 * A subclass that needs its own guard defines a registered symbol on its
 * prototype and overrides `is` to look for it.
 *
 * A guard identifies an error, not what cancelled a scope. Anyone can abort
 * with one of these errors, so read the scope's `cancellation` for its source.
 */
export abstract class ResilienceError extends Error {
  abstract readonly code: string

  static {
    identify(this.prototype, RESILIENCE_ERROR)
  }

  static is(this: void, value: unknown): value is ResilienceError {
    return hasIdentifier(value, RESILIENCE_ERROR)
  }
}
