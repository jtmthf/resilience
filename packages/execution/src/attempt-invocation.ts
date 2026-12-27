import { classifyUnrun } from './classifier.js'
import { createContext } from './context.js'
import { UnsafeRepetitionError } from './errors.js'
import type { AttemptType } from './identity.js'
import { interruption } from './interruption.js'
import type { Layer, LayerCall, OperationServices } from './layer.js'
import { rejected, type Outcome } from './outcome.js'
import { captureOutcome, type Work } from './work.js'

/** The innermost layer, where each call makes at most one physical attempt. */
export function createAttemptLayer(work: Work<unknown>, services: OperationServices): Layer {
  return { run: (call) => invokeAttempt({ work, call }, services), canReplaceValues: false }
}

async function invokeAttempt(
  { work, call }: { readonly work: Work<unknown>; readonly call: LayerCall },
  services: OperationServices,
): Promise<Outcome<unknown>> {
  const { operation, runtime, publisher, scopes, history, classifications } = services
  const { attributes, cancellation, parentPolicy } = call
  const parent = parentPolicy && { parentPolicyId: parentPolicy.id }
  const typeOf = (number: number): AttemptType =>
    call.attemptType ?? (number === 1 ? 'initial' : 'retry')
  const record = history.reserve(() => !interruption(cancellation))
  if (UnsafeRepetitionError.is(record)) {
    publisher?.repetitionDenied({
      reason: record.reason,
      attemptType: typeOf(history.nextNumber),
      ...parent,
    })
    return rejected(record)
  }
  try {
    const id = runtime.generateId()
    const startedAt = runtime.time.monotonicNow()
    const before = interruption(cancellation)
    if (before) return before
    const number = history.announce()
    const attempt = Object.freeze({
      id,
      operationId: operation.id,
      number,
      type: typeOf(number),
      startedAt,
    })
    publisher?.attemptStarted(attempt, parent ?? {})
    // Observers must receive a queued start before its work can run.
    if (publisher?.isDelivering === true) await Promise.resolve()
    const cancelled = interruption(cancellation)
    if (cancelled) {
      // An announced attempt keeps its number and settles even though its work never ran.
      publisher?.attemptSettled(attempt, {
        outcome: cancelled,
        late: scopes.isSettled,
        classification: classifyUnrun(cancelled),
        attributes,
        ...parent,
      })
      return cancelled
    }
    const { scope } = scopes.open(
      { enclosing: parentPolicy?.openScope, cancellation },
      { kind: 'attempt', info: attempt },
    )
    const context = createContext({ fields: { operation, attempt, runtime }, scope }, attributes)
    record.invoke()
    const outcome = await captureOutcome(work, { context, scope })
    const classification = classifications.ofAttempt(outcome, context)
    const settledAttempt = history.settle(record, { outcome, classification })
    publisher?.attemptSettled(attempt, {
      outcome,
      late: scopes.isSettled,
      classification,
      attributes,
      ...parent,
    })
    scopes.layerReturned(scope)
    // Reading cancellation enforces overdue deadlines even before timer delivery.
    const ended = interruption(cancellation)
    if (ended) {
      history.abandon(settledAttempt)
      return ended
    }
    call.delivery?.receive(settledAttempt)
    return outcome
  } finally {
    history.release(record)
  }
}
