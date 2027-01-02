import { ScopeDisposedError } from './scope-disposed-error.js'

const errors: { stackTraceLimit?: number | undefined } = Error

/**
 * Every scope whose signal was read needs a reason when it ends. Its stack would only show
 * who disposed it, and capturing one costs more than the rest of the scope.
 */
export function createDisposalReason(): ScopeDisposedError {
  const limit = errors.stackTraceLimit
  // Only V8 and JavaScriptCore have the limit, and setting it elsewhere would leave it behind.
  if (limit === undefined) return new ScopeDisposedError()
  try {
    errors.stackTraceLimit = 0
  } catch {
    // A host that locks down its globals keeps the stack.
    return new ScopeDisposedError()
  }
  try {
    return new ScopeDisposedError()
  } finally {
    errors.stackTraceLimit = limit
  }
}
