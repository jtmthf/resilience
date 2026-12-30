import { CancellationError } from '@resiliencejs/cancellation'
import { Deadline, type MonotonicInstant } from '@resiliencejs/time'
import type { Attributes } from './attributes.js'
import { PolicyContextView, type PolicyScope } from './context-view.js'
import { createContinuation, joinWithin, runDownstream } from './continuation.js'
import type { Extent } from './extent.js'
import { createId, type AttemptType, type PolicyInfo, type ScopeSubject } from './identity.js'
import type {
  CallingPolicy,
  Complete,
  JoinedAttempt,
  Layer,
  LayerCall,
  OperationServices,
  RuntimePolicy,
} from './layer.js'
import { interruptionReason, reportsLastOutcome, type LastOutcomes } from './last-outcomes.js'
import type { ObservedInvocation } from './observation.js'
import type { ClassifiedOutcome } from './classification.js'
import { success, type Interrupted, type Outcome } from './outcome.js'
import type { Continuation } from './policy.js'
import {
  answerOf,
  beginCall,
  reactionOf,
  type Reaction,
  type ReactionCall,
  type Repetition,
} from './reaction.js'
import { instantOf, readClock } from './reading.js'
import { ExecutionScope } from './scope.js'
import type { Settling } from './settling.js'

interface Response<Result> {
  readonly reaction: Reaction<unknown>
  readonly complete: Complete<Result>
  /** The attributes that the call received, if they differ from the policy's own. */
  readonly attributes?: Attributes | undefined
}

interface Ending {
  /** What the policy itself supplied, passed on or failed with. */
  readonly supplied: Outcome<unknown>
  /** The interruption that takes precedence over it. */
  readonly replacement?: Outcome<unknown> | undefined
}

const createReturnReason = (): unknown =>
  new CancellationError('The policy returned before this work finished')

/** Nests policies around a layer, outermost first. */
export function nestPolicies(policies: readonly RuntimePolicy[], innermost: Layer): Layer {
  return policies.reduceRight<Layer>(
    (downstream, policy) => new PolicyLayer(policy, downstream),
    innermost,
  )
}

/** Wraps a policy around the layers below it. */
class PolicyLayer implements Layer {
  readonly policy: RuntimePolicy
  readonly reaction: Reaction<unknown> | undefined
  readonly downstream: Layer
  readonly canReplaceValues: boolean
  readonly reportsLastOutcome: boolean

  constructor(policy: RuntimePolicy, downstream: Layer) {
    this.policy = policy
    this.reaction = reactionOf(policy)
    this.downstream = downstream
    this.reportsLastOutcome = reportsLastOutcome(policy)
    this.canReplaceValues =
      downstream.canReplaceValues || policy.transform === true || policy.suppliesValue === true
  }

  run<Result>(call: LayerCall, complete: Complete<Result>): Settling<Result> {
    const { reaction } = this
    const invocation = new PolicyInvocation(this, call)
    invocation.begin()
    if (call.services.publisher?.isDelivering === true) {
      return Promise.resolve().then(() =>
        reaction ? invocation.react(reaction, complete) : invocation.wrap().then(complete),
      )
    }
    return reaction ? invocation.react(reaction, complete) : invocation.wrap().then(complete)
  }

  join<Result>(call: LayerCall, complete: Complete<Result>): JoinedAttempt<Result> {
    const { reaction } = this
    if (reaction === undefined) throw new Error('Expected a policy that has yet to act')
    const invocation = new PolicyInvocation(this, call)
    // The kernel repeats only on behalf of the policy next to the work, and only this entry
    // into that policy made those calls.
    if (this.downstream.isAttempt === true) invocation.repetition = call.services.priorRepetition
    invocation.begin()
    const answer = (outcome: Outcome<unknown>): Settling<Result> =>
      invocation.respond(outcome, { reaction, complete })
    const limit = reaction.budget && call.services.priorLimit
    return limit
      ? joinWithin({ invocation, call, layer: this.downstream, limit }, answer)
      : this.downstream.join(invocation, answer)
  }
}

/** One entry into a policy, which owns the calls that it makes to the layers below. */
class PolicyInvocation
  extends ExecutionScope<OperationServices>
  implements PolicyScope, CallingPolicy, LayerCall, ObservedInvocation, ReactionCall
{
  readonly #layer: PolicyLayer
  readonly #call: LayerCall
  readonly #id: symbol | undefined
  #info: PolicyInfo | undefined
  #context: PolicyContextView | undefined
  #next: Continuation<unknown> | undefined
  repetition: Repetition | undefined
  enteredAsObserved: MonotonicInstant | undefined
  /** Present if a deadline could end this policy and has to report what it last received. */
  #lastOutcomes: LastOutcomes | undefined
  /** The latest result that the continuation supplied. Earlier ones spill into a set. */
  #received: Outcome<unknown> | undefined
  #receivedEarlier: WeakSet<Outcome<unknown>> | undefined

  constructor(layer: PolicyLayer, call: LayerCall) {
    const { services, caller } = call
    super(call.extent, { services, owner: caller })
    this.#layer = layer
    this.#call = call
    this.#id = createId(services.runtime)
  }

  get policy(): PolicyInfo {
    const { name, instance } = this.#layer.policy
    this.#info ??= Object.freeze({ id: this.#id ?? Symbol(), name, instance })
    return this.#info
  }

  // Without overrides, the invocation is itself the call to the layer below.
  get caller(): CallingPolicy {
    return this
  }

  get extent(): Extent {
    return this
  }

  get attributes(): Attributes {
    return this.#call.attributes
  }

  get delivery(): LayerCall['delivery'] {
    return this.#call.delivery
  }

  get subject(): ScopeSubject {
    return { kind: 'policy', info: this.policy }
  }

  get attemptType(): AttemptType | undefined {
    return this.#call.attemptType
  }

  get parentPolicyId(): symbol | undefined {
    return this.#call.caller?.policy.id
  }

  /** Whether this policy invocation, and every one enclosing it, is still running. */
  get isOpen(): boolean {
    return !this.isClosed && (this.#call.caller?.isOpen ?? true)
  }

  // The first call of a reaction ends before it can return, but any other can be left running.
  protected override get canCloseEarly(): boolean {
    return this.#layer.reaction === undefined || this.#next !== undefined
  }

  get runtime(): ReactionCall['runtime'] {
    return this.services.runtime
  }

  // An arrow function would cost every invocation a field, so callers must use it as a method.
  enteredAt(): MonotonicInstant {
    return instantOf(this.services.readStart() ?? readClock(this.runtime.time))
  }

  get context(): PolicyContextView {
    this.#context ??= new PolicyContextView(this, this.#call.attributes)
    return this.#context
  }

  get next(): Continuation<unknown> {
    this.#next ??= createContinuation({
      invocation: this,
      call: this.#call,
      downstream: this.#layer.downstream,
      nest: (policies) => this.#nest(policies),
    })
    return this.#next
  }

  #nest(policies: readonly RuntimePolicy[]): Layer {
    const { policy, downstream } = this.#layer
    const demanding = policies.find((candidate) => candidate.requiresSemantics === true)
    if (demanding && policy.requiresSemantics !== true) {
      throw new TypeError(
        `Policy "${policy.name}" must declare requiresSemantics to continue through "${demanding.name}"`,
      )
    }
    return nestPolicies(policies, downstream)
  }

  emitEvent(type: string, payload: () => unknown): void {
    this.services.publisher?.policyEvent({
      invocation: this,
      isClosed: this.isClosed,
      type,
      payload,
    })
  }

  begin(): void {
    this.open()
    this.services.publisher?.policyEntered(this)
  }

  /** Call once nothing can keep the policy from acting. */
  #startReporting(): void {
    if (!this.#layer.reportsLastOutcome || this.deadline === Deadline.never) return
    this.#lastOutcomes = this.services.lastOutcomes
    this.#lastOutcomes.entered(this)
  }

  /** Classifies a result from downstream for this policy, remembering where it came from. */
  receive(
    outcome: Outcome<unknown>,
    attributes = this.#call.attributes,
  ): ClassifiedOutcome<unknown> {
    const classified = this.services.classifications.ofOperation(outcome, attributes)
    if (this.#received !== undefined && this.#received !== classified) {
      this.#receivedEarlier ??= new WeakSet()
      this.#receivedEarlier.add(this.#received)
    }
    this.#received = classified
    this.#lastOutcomes?.received(this, classified)
    return classified
  }

  /** Runs a policy that decides for itself when to continue. */
  async wrap(): Promise<Outcome<unknown>> {
    const cancelled = this.interrupted
    if (cancelled) return this.#end({ supplied: cancelled })
    this.#startReporting()
    try {
      return this.#succeed(await this.#layer.policy.wrap(this.context, this.next))
    } catch (error) {
      return this.#fail(error)
    }
  }

  /** Runs a policy whose first call the kernel makes on its behalf. */
  react<Result>(reaction: Reaction<unknown>, complete: Complete<Result>): Settling<Result> {
    const cancelled = this.interrupted
    if (cancelled) return complete(this.#end({ supplied: cancelled }))
    this.#startReporting()
    let overrides
    try {
      overrides = beginCall(reaction, this)
    } catch (error) {
      return complete(this.#fail(error))
    }
    const fail = (error: unknown): Settling<Result> => complete(this.#fail(error))
    const attributes = overrides?.attributes
    const answer = (outcome: Outcome<unknown>): Settling<Result> =>
      this.respond(outcome, { reaction, complete, attributes })
    try {
      const { downstream } = this.#layer
      return runDownstream(
        { invocation: this, call: this.#call, layer: downstream, overrides, fail },
        answer,
      )
    } catch (error) {
      // Completing never throws, so the kernel could not make the call.
      return fail(error)
    }
  }

  /** Completes the invocation with the reaction to its first result. */
  respond<Result>(
    outcome: Outcome<unknown>,
    { reaction, complete, attributes }: Response<Result>,
  ): Settling<Result> {
    let supplied: Settling<Outcome<unknown>>
    try {
      const received = this.receive(outcome, attributes)
      if (reaction.isPrivate !== true) Object.freeze(received)
      supplied = this.#decide(received, reaction)
    } catch (error) {
      return complete(this.#fail(error))
    }
    return supplied instanceof Promise
      ? supplied.then(
          (result) => complete(this.#succeed(result)),
          (error: unknown) => complete(this.#fail(error)),
        )
      : complete(this.#succeed(supplied))
  }

  #decide(
    received: ClassifiedOutcome<unknown>,
    reaction: Reaction<unknown>,
  ): Settling<Outcome<unknown>> {
    const answered = answerOf(reaction, received)
    // An observer would miss the events that only a full response reports.
    const isMissed = answered !== received && this.services.publisher !== undefined
    if (answered === undefined || isMissed)
      return reaction.respond ? reaction.respond(received, this) : received
    // An interruption would replace anything supplied, so there is nothing to answer.
    return answered !== received && this.interrupted ? received : answered
  }

  #succeed(supplied: Outcome<unknown>): Outcome<unknown> {
    // An outcome retained from another invocation did not come from downstream.
    const isReceived =
      (this.#received !== undefined && this.#received === supplied) ||
      this.#receivedEarlier?.has(supplied) === true
    const outcome = isReceived ? supplied : attribute(supplied, this.policy)
    const ended = this.#exit()
    if (!ended) return this.#end({ supplied: outcome })
    // An interruption replaces any other result, but a policy can pass on the same one. An error
    // with the last outcome of a child counts as another, since only the child reports that.
    const isPassedOn = outcome.kind === ended.kind && outcome.error === ended.error
    return this.#end({ supplied: outcome, replacement: isPassedOn ? undefined : ended })
  }

  #fail(error: unknown): Outcome<unknown> {
    const ended = this.#exit()
    // Passing on the reason for its own interruption is not a defect.
    if (ended && ended.error === interruptionReason(error)) return this.#end({ supplied: ended })
    const { policy } = this
    this.services.policyFailed(policy, error)
    const outcome: Outcome<never> = {
      kind: 'failure',
      failureSource: 'policy-exception',
      error,
      policy,
    }
    return this.#end({ supplied: outcome, replacement: ended })
  }

  /** How the invocation was interrupted, if it was. Call it once there is nothing left to do. */
  #exit(): Interrupted | undefined {
    const { interrupted } = this
    this.#lastOutcomes?.exited(this)
    return interrupted
  }

  /** Ends the invocation and returns what the next outer layer receives. */
  #end({ supplied, replacement }: Ending): Outcome<unknown> {
    const { publisher, classifications } = this.services
    this.close(createReturnReason)
    if (publisher) {
      const { attributes } = this.#call
      publisher.policyExited(this, () => {
        // The next outer layer reuses this answer, so observing only adds classifier
        // calls for an outcome that an interruption discards.
        const { classification } = classifications.ofOperation(supplied, attributes)
        return { outcome: supplied, classification, attributes }
      })
    }
    this.returned()
    return replacement ?? supplied
  }
}

/** Records the policy that supplied an outcome. Throws if an untyped policy supplied none. */
export function attribute<T>(outcome: Outcome<T>, policy: PolicyInfo): Outcome<T> {
  if (outcome.kind === 'failure') {
    return { kind: 'failure', failureSource: 'policy', error: outcome.error, policy }
  }
  return outcome.kind === 'success' ? { ...success(outcome.value), policy } : { ...outcome, policy }
}
