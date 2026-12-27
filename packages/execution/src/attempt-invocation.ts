import { classifyUnrun } from './classifier.js'
import { AttemptContextView } from './context-view.js'
import { UnsafeRepetitionError } from './errors.js'
import { createId, type AttemptInfo, type AttemptType, type ScopeSubject } from './identity.js'
import type {
  AttemptScope,
  Complete,
  JoinedAttempt,
  Layer,
  LayerCall,
  OperationServices,
} from './layer.js'
import { rejected, success, type AttemptOutcome, type Outcome } from './outcome.js'
import { instantOf, readClock, type Reading } from './reading.js'
import { ExecutionScope } from './scope.js'
import type { Settling } from './settling.js'
import { pendingResult } from './work.js'

/** The innermost layer, where each call makes at most one physical attempt. */
export const attemptLayer: Layer = {
  canReplaceValues: false,
  isAttempt: true,
  run<Result>(call: LayerCall, complete: Complete<Result>): Settling<Result> {
    const { history, publisher } = call.services
    const reason = history.denial
    if (reason !== undefined) {
      publisher?.repetitionDenied({
        reason,
        attemptType: typeOf(call, history.nextNumber),
        ...parentOf(call),
      })
      const eligibility = history.check()
      return complete(
        rejected(new UnsafeRepetitionError(reason, eligibility.eligible ? {} : eligibility)),
      )
    }
    return new AttemptInvocation(call).run(complete)
  },
  join<Result>(call: LayerCall, complete: Complete<Result>): JoinedAttempt<Result> {
    return new AttemptInvocation(call).join(complete)
  },
}

function typeOf({ attemptType }: LayerCall, number: number): AttemptType {
  return attemptType ?? (number === 1 ? 'initial' : 'retry')
}

function parentOf({ caller }: LayerCall): { readonly parentPolicyId?: symbol } | undefined {
  return caller && { parentPolicyId: caller.policy.id }
}

class AttemptInvocation extends ExecutionScope<OperationServices> implements AttemptScope {
  readonly #call: LayerCall
  readonly #startedAt: Reading | undefined
  readonly #id: symbol | undefined
  #number = 0
  #info: AttemptInfo | undefined

  constructor(call: LayerCall) {
    const { services } = call
    super(call.extent, { services, owner: call.caller })
    this.#call = call
    services.history.reserve(this)
    try {
      this.#id = createId(services.runtime)
      this.#startedAt = services.readStart()
    } catch (error) {
      services.history.release(this)
      throw error
    }
  }

  get attempt(): AttemptInfo {
    this.#info ??= Object.freeze({
      id: this.#id ?? Symbol(),
      operationId: this.services.operation.id,
      number: this.#number,
      type: typeOf(this.#call, this.#number),
      startedAt: instantOf(this.#startedAt ?? readClock(this.services.runtime.time)),
    })
    return this.#info
  }

  get subject(): ScopeSubject {
    return { kind: 'attempt', info: this.attempt }
  }

  get isAbandoned(): boolean {
    return this.#call.extent.interrupted !== undefined
  }

  run<Result>(complete: Complete<Result>): Settling<Result> {
    const { history, publisher } = this.services
    const before = this.#call.isActive === true ? undefined : this.#call.extent.interrupted
    if (before) {
      history.release(this)
      return complete(before)
    }
    this.#number = history.announce()
    if (publisher) {
      publisher.attemptStarted(this.attempt, parentOf(this.#call) ?? {})
      // Observers must receive a queued start before its work can run.
      if (publisher.isDelivering) return Promise.resolve().then(() => this.#invoke(complete))
    }
    return this.#invoke(complete)
  }

  /** Begins an attempt whose work is already running. */
  join<Result>(complete: Complete<Result>): JoinedAttempt<Result> {
    this.#number = this.services.history.announce()
    this.open()
    this.services.history.invoke(this)
    const context = new AttemptContextView(this, this.#call.attributes)
    return { attempt: this, settle: (outcome) => complete(this.#settle(outcome, context)) }
  }

  #invoke<Result>(complete: Complete<Result>): Settling<Result> {
    const { history, publisher, isSettled, work } = this.services
    const { attributes, extent } = this.#call
    // Only observers could have interrupted the attempt since it began.
    const cancelled = publisher && extent.interrupted
    if (cancelled) {
      // An announced attempt keeps its number and settles even though its work never ran.
      publisher.attemptSettled(this.attempt, {
        outcome: cancelled,
        late: isSettled,
        classification: classifyUnrun(cancelled),
        attributes,
        ...parentOf(this.#call),
      })
      history.release(this)
      return complete(cancelled)
    }
    this.open()
    const context = new AttemptContextView(this, attributes)
    history.invoke(this)
    let outcome: AttemptOutcome<unknown>
    try {
      const value: unknown = work(context)
      const pending = pendingResult(value)
      if (pending) {
        return pending.then(
          (result) => complete(this.#settle(success(result), context)),
          (error: unknown) => complete(this.#settle(applicationFailure(error), context)),
        )
      }
      outcome = success(value)
    } catch (error) {
      outcome = applicationFailure(error)
    }
    // Nothing may join the attempt now, but it settles in a turn of its own as it would
    // after a promise, so that a caller can receive its handle first.
    this.#closeSafely()
    return Promise.resolve(outcome).then((settled) => complete(this.#settle(settled, context)))
  }

  /** Closes the attempt, which must still settle if a faulty time source makes that throw. */
  #closeSafely(): void {
    try {
      this.close()
    } catch {
      // Settling reads the clock again, and reports the error if it is still failing.
    }
  }

  /** Records how the work finished and returns what its caller receives. */
  #settle(outcome: AttemptOutcome<unknown>, context: AttemptContextView): Outcome<unknown> {
    const { services } = this
    const { history, publisher, classifications } = services
    const { attributes, extent, delivery } = this.#call
    this.#closeSafely()
    const classified = classifications.ofAttempt(outcome, { context, attributes })
    const settled = history.settle(this, classified)
    try {
      publisher?.attemptSettled(this.attempt, {
        outcome,
        late: services.isSettled,
        classification: classified.classification,
        attributes,
        ...parentOf(this.#call),
      })
      this.returned()
      // Reading cancellation enforces overdue deadlines even before timer delivery.
      const ended = extent.interrupted
      if (ended) {
        history.abandon(settled)
        return ended
      }
      delivery?.receive(settled)
      return outcome
    } finally {
      history.release(this)
    }
  }
}

function applicationFailure(error: unknown): AttemptOutcome<never> {
  return { kind: 'failure', failureSource: 'application', error }
}
