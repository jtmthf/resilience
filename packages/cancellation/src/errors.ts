/** The reason a scope is cancelled when its owner gives none. */
export class CancellationError extends Error {
  readonly code = 'ERR_CANCELLED'

  constructor(message = 'The cancellation scope was cancelled') {
    super(message)
    this.name = 'CancellationError'
  }
}

/** The reason an expired deadline cancels its scope. */
export class DeadlineExceededError extends Error {
  readonly code = 'ERR_DEADLINE_EXCEEDED'

  constructor(message = 'The cancellation scope deadline was exceeded') {
    super(message)
    this.name = 'DeadlineExceededError'
  }
}

/** The reason disposal cancels an active scope, also thrown when a disposed scope is used as a parent. */
export class ScopeDisposedError extends Error {
  readonly code = 'ERR_SCOPE_DISPOSED'

  constructor(message = 'The cancellation scope was disposed') {
    super(message)
    this.name = 'ScopeDisposedError'
  }
}
