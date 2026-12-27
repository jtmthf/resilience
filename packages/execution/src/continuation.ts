import { AttemptDelivery } from './attempts.js'
import type { Attributes } from './attributes.js'
import type { ClassifiedOutcome } from './classification.js'
import { interruption, waitWithin } from './interruption.js'
import type { Layer, LayerCall, OperationServices, ParentPolicy } from './layer.js'
import { rejected, type Outcome } from './outcome.js'
import type { Continuation, ContinuationOverrides, RepeatOptions, WaitLimits } from './policy.js'
import { ContinuationClosedError } from './rejection.js'

interface ContinuationOptions {
  readonly downstream: Layer
  /** The call that invoked the policy. */
  readonly call: LayerCall
  /** The policy invocation that receives the continuation. */
  readonly policy: ParentPolicy
  /** Whether this policy invocation, and every one enclosing it, is still running. */
  readonly isOpen: () => boolean
}

interface IssuedContinuation {
  readonly next: Continuation<unknown>
  /** Whether this continuation supplied the outcome, rather than the policy itself. */
  readonly isReceived: (outcome: Outcome<unknown>) => boolean
}

/** Gives one policy invocation its access to the layers below it. */
export function createContinuation(
  { downstream, call, policy, isOpen }: ContinuationOptions,
  { history, classifications }: Pick<OperationServices, 'history' | 'classifications'>,
): IssuedContinuation {
  const { attributes } = call
  const { cancellation: enclosing } = policy.openScope.scope
  const received = new WeakSet<Outcome<unknown>>()

  async function continueDownstream(
    overrides: ContinuationOverrides = {},
  ): Promise<Outcome<unknown>> {
    const proceed = (
      limits: Pick<LayerCall, 'cancellation' | 'delivery'>,
    ): Promise<Outcome<unknown>> =>
      downstream.run({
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
      return proceed({ cancellation: enclosing, delivery: call.delivery })
    const delivery = new AttemptDelivery(call.delivery)
    const result = await waitWithin(
      { parent: enclosing, signal, deadline },
      async (cancellation) => ({ answer: await proceed({ cancellation, delivery }) }),
    )
    if ('answer' in result) return result.answer
    // The interruption replaced any result that an inner policy already held.
    history.abandon(delivery.result)
    return result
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
    if (downstream.canReplaceValues && result.kind === 'success') return undefined
    history.deliverLate(call.delivery)
    return deliver(result)
  }

  const next: Continuation<unknown> = Object.freeze(
    Object.assign(
      async (overrides?: ContinuationOverrides) =>
        deliver(
          isOpen()
            ? (interruption(enclosing) ?? (await continueDownstream(overrides)))
            : rejected(new ContinuationClosedError()),
          overrides?.attributes ?? attributes,
        ),
      {
        checkRepetition: () => history.check(),
        shouldRepeat: (
          { classification: { retryability } }: ClassifiedOutcome<unknown>,
          { retryUnknown = false }: RepeatOptions = {},
        ) =>
          (retryability === 'retryable' || (retryUnknown && retryability === 'unknown')) &&
          isOpen() &&
          !interruption(enclosing) &&
          history.check().eligible,
        waitForOutstanding,
      },
    ),
  )

  return { next, isReceived: (outcome) => received.has(outcome) }
}
