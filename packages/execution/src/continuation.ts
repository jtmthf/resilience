import { AttemptDelivery } from './attempts.js'
import type { Attributes } from './attributes.js'
import type { ClassifiedOutcome } from './classification.js'
import { interruption, waitWithin } from './interruption.js'
import type { Layer, LayerCall, OperationServices, ParentPolicy, RuntimePolicy } from './layer.js'
import { rejected, type Outcome } from './outcome.js'
import type {
  Continuation,
  ContinuationOverrides,
  ShouldRepeatOptions,
  WaitLimits,
} from './policy.js'
import { ContinuationClosedError } from './rejection.js'

interface ContinuationOptions {
  readonly downstream: Layer
  /** The call that invoked the policy. */
  readonly call: LayerCall
  /** The policy invocation that receives the continuation. */
  readonly policy: ParentPolicy
  /** Whether this policy invocation, and every one enclosing it, is still running. */
  readonly isOpen: () => boolean
  /** Nests policies around `downstream`. Throws if this policy cannot continue through them. */
  readonly nest: (policies: readonly RuntimePolicy[]) => Layer
}

interface IssuedContinuation {
  readonly next: Continuation<unknown>
  /** Whether this continuation supplied the outcome, rather than the policy itself. */
  readonly isReceived: (outcome: Outcome<unknown>) => boolean
}

/** Gives one policy invocation its access to the layers below it. */
export function createContinuation(
  { downstream, call, policy, isOpen, nest }: ContinuationOptions,
  { history, classifications }: Pick<OperationServices, 'history' | 'classifications'>,
): IssuedContinuation {
  const { attributes } = call
  const { cancellation: enclosing } = policy.openScope.scope
  const received = new WeakSet<Outcome<unknown>>()
  let { canReplaceValues } = downstream

  async function run(
    layer: Layer,
    overrides: ContinuationOverrides = {},
  ): Promise<Outcome<unknown>> {
    const invoke = (
      limits: Pick<LayerCall, 'cancellation' | 'delivery'>,
    ): Promise<Outcome<unknown>> =>
      layer.run({
        attributes: overrides.attributes ?? attributes,
        attemptType: overrides.attemptType ?? call.attemptType,
        isOpen,
        parentPolicy: policy,
        ...limits,
      })
    const { deadline } = overrides
    const narrowed =
      deadline !== undefined && enclosing.deadline.constrain(deadline) !== enclosing.deadline
    // A derived context passed as the overrides carries the signal that already applies.
    const signal = overrides.signal === enclosing.signal ? undefined : overrides.signal
    if (!narrowed && signal === undefined)
      return invoke({ cancellation: enclosing, delivery: call.delivery })
    const delivery = new AttemptDelivery(call.delivery)
    const result = await waitWithin(
      { parent: enclosing, signal, deadline },
      async (cancellation) => ({ answer: await invoke({ cancellation, delivery }) }),
    )
    if ('answer' in result) return result.answer
    // The interruption replaced any result that an inner policy already held.
    history.abandon(delivery.result)
    return result
  }

  async function proceed(
    select: () => Layer,
    overrides?: ContinuationOverrides,
  ): Promise<ClassifiedOutcome<unknown>> {
    return deliver(
      isOpen()
        ? (interruption(enclosing) ?? (await run(select(), overrides)))
        : rejected(new ContinuationClosedError()),
      overrides?.attributes ?? attributes,
    )
  }

  function deliver(
    outcome: Outcome<unknown>,
    branch: Attributes = attributes,
  ): ClassifiedOutcome<unknown> {
    const classified = classifications.ofOperation(outcome, {
      attributes: branch,
      contextWith: policy.openScope.contextWith,
    })
    received.add(classified)
    return classified
  }

  async function waitForOutstanding(
    limits: WaitLimits = {},
  ): Promise<ClassifiedOutcome<unknown> | undefined> {
    if (!isOpen()) return deliver(rejected(new ContinuationClosedError()))
    const { signal, deadline } = limits
    const late = await waitWithin({ parent: enclosing, signal, deadline }, async (scope) => ({
      result: await history.lateResult(scope),
    }))
    if ('kind' in late) return deliver(late)
    const { result } = late
    if (result === undefined) return undefined
    // The raw value never passed through the transformation this policy sits outside.
    if (canReplaceValues && result.kind === 'success') return undefined
    history.deliverLate(call.delivery)
    return deliver(result)
  }

  const next: Continuation<unknown> = Object.freeze(
    Object.assign((overrides?: ContinuationOverrides) => proceed(() => downstream, overrides), {
      through: (
        layer: RuntimePolicy | { readonly policies: readonly RuntimePolicy[] },
        overrides?: ContinuationOverrides,
      ) =>
        proceed(() => {
          const branch = nest('wrap' in layer ? [layer] : layer.policies)
          canReplaceValues ||= branch.canReplaceValues
          return branch
        }, overrides),
      checkRepetition: () => history.check(),
      shouldRepeat: (
        { classification: { retryability } }: ClassifiedOutcome<unknown>,
        { retryUnknown = false }: ShouldRepeatOptions = {},
      ) =>
        (retryability === 'retryable' || (retryUnknown && retryability === 'unknown')) &&
        isOpen() &&
        !interruption(enclosing) &&
        history.check().eligible,
      waitForOutstanding,
    }),
  )

  return { next, isReceived: (outcome) => received.has(outcome) }
}
