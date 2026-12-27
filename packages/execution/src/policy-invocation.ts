import { CancellationError } from '@resilience/cancellation'
import type { MonotonicInstant } from '@resilience/time'
import type { Attributes } from './attributes.js'
import { PolicyContextView, type PolicyScope } from './context-view.js'
import { createContinuation, runDownstream } from './continuation.js'
import type { Extent } from './extent.js'
import { createId, type AttemptType, type PolicyInfo, type ScopeSubject } from './identity.js'
import type {
  Caller,
  Complete,
  JoinedAttempt,
  Layer,
  LayerCall,
  OperationServices,
  RuntimePolicy,
} from './layer.js'
import type { PolicyInvocation as ObservedInvocation } from './observation.js'
import type { ClassifiedOutcome } from './classification.js'
import { success, type Outcome } from './outcome.js'
import type { Continuation, Reaction, ReactionCall, Repetition } from './policy.js'
import { instantOf, readClock } from './reading.js'
import { ExecutionScope } from './scope.js'
import type { Settling } from './settling.js'

interface Response<Result> {
  readonly reaction: Reaction<unknown>
  readonly complete: Complete<Result>
  /** The attributes that the call received, if they differ from the policy's own. */
  readonly attributes?: Attributes | undefined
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
  readonly downstream: Layer
  readonly canReplaceValues: boolean

  constructor(policy: RuntimePolicy, downstream: Layer) {
    this.policy = policy
    this.downstream = downstream
    this.canReplaceValues =
      downstream.canReplaceValues || policy.transform === true || policy.suppliesValue === true
  }

  run<Result>(call: LayerCall, complete: Complete<Result>): Settling<Result> {
    const { reaction } = this.policy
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
    const { reaction } = this.policy
    if (reaction === undefined) throw new Error('Expected a policy that has yet to act')
    const invocation = new PolicyInvocation(this, call)
    invocation.begin()
    return this.downstream.join(invocation, (outcome) =>
      invocation.respond(outcome, { reaction, complete }),
    )
  }
}

/** One entry into a policy, which owns the calls that it makes to the layers below. */
class PolicyInvocation
  extends ExecutionScope<OperationServices>
  implements PolicyScope, Caller, LayerCall, ObservedInvocation, ReactionCall
{
  readonly #layer: PolicyLayer
  readonly #call: LayerCall
  readonly #id: symbol | undefined
  #info: PolicyInfo | undefined
  #context: PolicyContextView | undefined
  #next: Continuation<unknown> | undefined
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
  get caller(): Caller {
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

  // A reaction returns only once its calls have, unless something interrupts it first.
  protected override get canCloseEarly(): boolean {
    return this.#layer.policy.reaction === undefined
  }

  get runtime(): ReactionCall['runtime'] {
    return this.services.runtime
  }

  // An arrow function would cost every invocation a field, so callers must use it as a method.
  enteredAt(): MonotonicInstant {
    return instantOf(this.services.readStart() ?? readClock(this.runtime.time))
  }

  get repetition(): Repetition | undefined {
    // The kernel repeats only on behalf of the policy next to the work.
    return this.#layer.downstream.isAttempt === true ? this.services.repetition : undefined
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
    return classified
  }

  /** Runs a policy that decides for itself when to continue. */
  async wrap(): Promise<Outcome<unknown>> {
    const cancelled = this.interrupted
    if (cancelled) return this.#end(cancelled, cancelled)
    try {
      return this.#succeed(await this.#layer.policy.wrap(this.context, this.next))
    } catch (error) {
      return this.#fail(error)
    }
  }

  /** Runs a policy whose first call the kernel makes on its behalf. */
  react<Result>(reaction: Reaction<unknown>, complete: Complete<Result>): Settling<Result> {
    const cancelled = this.interrupted
    if (cancelled) return complete(this.#end(cancelled, cancelled))
    let overrides
    try {
      overrides = reaction.begin?.(this)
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
    { answer, respond }: Reaction<unknown>,
  ): Settling<Outcome<unknown>> {
    // An observer would miss the events that only a full response reports.
    const answered = this.services.publisher === undefined ? answer?.(received) : undefined
    return answered ?? (respond ? respond(received, this) : received)
  }

  #succeed(supplied: Outcome<unknown>): Outcome<unknown> {
    // An outcome retained from another invocation did not come from downstream.
    const isReceived =
      (this.#received !== undefined && this.#received === supplied) ||
      this.#receivedEarlier?.has(supplied) === true
    const outcome = isReceived ? supplied : attribute(supplied, this.policy)
    const ended = this.interrupted
    if (!ended) return this.#end(outcome, outcome)
    // An interruption replaces any other result, but a policy can pass on the same one.
    const isPassedOn = outcome.kind === ended.kind && outcome.error === ended.error
    return this.#end(outcome, isPassedOn ? outcome : ended)
  }

  #fail(error: unknown): Outcome<unknown> {
    const ended = this.interrupted
    // Passing on the reason for its own interruption is not a defect.
    if (ended && ended.error === error) return this.#end(ended, ended)
    const { policy } = this
    this.services.policyFailed(policy, error)
    const outcome: Outcome<never> = {
      kind: 'failure',
      failureSource: 'policy-exception',
      error,
      policy,
    }
    return this.#end(outcome, ended ?? outcome)
  }

  /**
   * Ends the invocation with what the policy itself supplied, passed on or failed with. Returns
   * what the next outer layer receives, where an interruption takes precedence.
   */
  #end(outcome: Outcome<unknown>, answer: Outcome<unknown>): Outcome<unknown> {
    const { publisher, classifications } = this.services
    this.close(createReturnReason)
    if (publisher) {
      const { attributes } = this.#call
      publisher.policyExited(this, () => {
        // The next outer layer reuses this answer, so observing only adds classifier
        // calls for an outcome that an interruption discards.
        const { classification } = classifications.ofOperation(outcome, attributes)
        return { outcome, classification, attributes }
      })
    }
    this.returned()
    return answer
  }
}

/** Records the policy that supplied an outcome. Throws if an untyped policy supplied none. */
export function attribute<T>(outcome: Outcome<T>, policy: PolicyInfo): Outcome<T> {
  if (outcome.kind === 'failure') {
    return { kind: 'failure', failureSource: 'policy', error: outcome.error, policy }
  }
  return outcome.kind === 'success' ? { ...success(outcome.value), policy } : { ...outcome, policy }
}
