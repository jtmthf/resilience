// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const RESILIENCE_ERROR = Symbol.for('@resiliencejs/ResilienceError')
const CANCELLATION_ERROR = Symbol.for('@resiliencejs/CancellationError')
const DEADLINE_EXCEEDED_ERROR = Symbol.for('@resiliencejs/DeadlineExceededError')
const SCOPE_DISPOSED_ERROR = Symbol.for('@resiliencejs/ScopeDisposedError')

// Defined on the prototype so subclasses inherit it and instances stay clean.
function identify(prototype: ResilienceError, identifier: symbol): void {
  Object.defineProperty(prototype, identifier, { value: true })
}

function hasIdentifier(value: unknown, identifier: symbol): boolean {
  return typeof value === 'object' && value !== null && identifier in value
}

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

/** The reason a scope is cancelled when its owner gives none. */
export class CancellationError extends ResilienceError {
  readonly code = 'ERR_CANCELLED'

  constructor(message = 'The cancellation scope was cancelled') {
    super(message)
    this.name = 'CancellationError'
  }

  static {
    identify(this.prototype, CANCELLATION_ERROR)
  }

  static override is(this: void, value: unknown): value is CancellationError {
    return hasIdentifier(value, CANCELLATION_ERROR)
  }
}

/** The reason an expired deadline cancels its scope. */
export class DeadlineExceededError extends ResilienceError {
  readonly code = 'ERR_DEADLINE_EXCEEDED'

  constructor(message = 'The cancellation scope deadline was exceeded', options?: ErrorOptions) {
    super(message, options)
    this.name = 'DeadlineExceededError'
  }

  static {
    identify(this.prototype, DEADLINE_EXCEEDED_ERROR)
  }

  static override is(this: void, value: unknown): value is DeadlineExceededError {
    return hasIdentifier(value, DEADLINE_EXCEEDED_ERROR)
  }
}

/** The reason disposal cancels an active scope, also thrown when a disposed scope is used as a parent. */
export class ScopeDisposedError extends ResilienceError {
  readonly code = 'ERR_SCOPE_DISPOSED'

  constructor(message = 'The cancellation scope was disposed') {
    super(message)
    this.name = 'ScopeDisposedError'
  }

  static {
    identify(this.prototype, SCOPE_DISPOSED_ERROR)
  }

  static override is(this: void, value: unknown): value is ScopeDisposedError {
    return hasIdentifier(value, SCOPE_DISPOSED_ERROR)
  }
}
