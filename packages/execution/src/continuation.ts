import {
  createCancellationScope,
  type CancellationScope,
  type CancellationScopeOptions,
} from '@resiliencejs/cancellation'
import { whenCancelled } from '@resiliencejs/cancellation/internal'
import type { TimeSource } from '@resiliencejs/time'
import { AttemptDelivery } from './attempts.js'
import type { Attributes } from './attributes.js'
import type { ClassifiedOutcome } from './classification.js'
import { Extent } from './extent.js'
import type { CallingPolicy, Complete, Layer, LayerCall, RuntimePolicy } from './layer.js'
import { rejected, type Interrupted, type Outcome } from './outcome.js'
import type {
  Continuation,
  ContinuationOverrides,
  ShouldRepeatOptions,
  WaitLimits,
} from './policy.js'
import { ContinuationClosedError } from './rejection.js'
import { promised, type Settling } from './settling.js'

/** The policy invocation that receives a continuation. */
interface Invocation extends CallingPolicy, LayerCall {
  receive(outcome: Outcome<unknown>, attributes?: Attributes): ClassifiedOutcome<unknown>
}

interface DownstreamCall<Result> {
  readonly invocation: Invocation
  /** The call that invoked the policy. */
  readonly call: LayerCall
  readonly layer: Layer
  readonly overrides: ContinuationOverrides | undefined
  /** Receives an error that kept a limited call from running. Rejects by default. */
  readonly fail?: (error: unknown) => Settling<Result>
}

/** Calls the layer below a policy, within any limits that its overrides add. */
export function runDownstream<Result>(
  { invocation, call, layer, overrides, fail }: DownstreamCall<Result>,
  complete: Complete<Result>,
): Settling<Result> {
  const { services } = invocation
  if (overrides === undefined) return layer.run(invocation, complete)
  const attributes = overrides.attributes ?? call.attributes
  const attemptType = overrides.attemptType ?? call.attemptType
  const inner = { services, caller: invocation, attributes, attemptType }
  const limits = narrow(invocation, overrides)
  if (limits === undefined)
    return layer.run({ ...inner, extent: invocation, delivery: call.delivery }, complete)
  const delivery = new AttemptDelivery(call.delivery)
  const isShared = layer.isAttempt !== true
  // Observers and a custom ID generator can interrupt an attempt before its work runs.
  const isActive =
    !isShared && services.publisher === undefined && services.runtime.generateId === Symbol
  return within<Outcome<unknown>, Result>(
    { enclosing: invocation, limits, isShared },
    {
      run: ({ extent }, settle) =>
        layer.run(
          { services, caller: invocation, attributes, attemptType, extent, delivery, isActive },
          settle,
        ),
      complete: (answer) => {
        if ('result' in answer) return complete(answer.result)
        // The interruption replaced any result that an inner policy already held.
        services.history.abandon(delivery.result)
        return complete(answer.interrupted)
      },
      fail,
    },
  )
}

type Limits = Pick<CancellationScopeOptions, 'signal' | 'deadline'>

/** The overrides that limit a call further than its policy already is. */
function narrow(
  invocation: Extent,
  { signal, deadline }: ContinuationOverrides,
): Limits | undefined {
  if (signal === undefined && deadline === undefined) return undefined
  // A derived context passed as the overrides carries the signal that already applies.
  const added =
    signal === undefined || signal === invocation.cancellation.signal ? undefined : signal
  const enclosing = invocation.deadline
  const narrowed = deadline !== undefined && enclosing.constrain(deadline) !== enclosing
  return narrowed || added !== undefined ? { signal: added, deadline } : undefined
}

type Waited<T> = { readonly result: T } | { readonly interrupted: Interrupted }

interface Wait {
  readonly extent: Extent
  readonly scope: CancellationScope
}

interface Bounds {
  readonly enclosing: Invocation
  readonly limits: Limits
  /** Whether the wait can hold more than one attempt. */
  readonly isShared: boolean
}

interface Bounded<T, Result> {
  readonly run: (wait: Wait, settle: (result: T) => void) => Settling<void>
  readonly complete: (answer: Waited<T>) => Settling<Result>
  /** Receives an error from `run`. Rejects by default. */
  readonly fail?: ((error: unknown) => Settling<Result>) | undefined
}

/** Microtasks between an interruption and the end of the wait that it interrupted. */
const TURNS_TO_STOP = 3

/**
 * Bounds a wait by a new extent, which ends with it. An interruption beats any
 * result. Whatever `run` started can outlive the wait.
 */
function within<T, Result>(
  { enclosing, limits: { signal, deadline }, isShared }: Bounds,
  { run, complete, fail = rejectWith }: Bounded<T, Result>,
): Promise<Result> {
  // Without anything that could interrupt it, the policy has nothing to pass on.
  const isInterruptible = enclosing.canStopCalls
  const { time } = enclosing.services.runtime
  const createScope = (source: Pick<TimeSource, 'monotonicNow' | 'schedule'>): CancellationScope =>
    createCancellationScope({
      parent: isInterruptible ? enclosing.cancellation : undefined,
      signal,
      deadline,
      time: source,
    })
  let scope: CancellationScope
  try {
    scope = createScope(time)
  } catch (error) {
    return Promise.resolve(fail(error))
  }
  return new Promise<Result>((resolve, reject) => {
    const canRenew = isInterruptible || signal !== undefined
    const renew = canRenew ? (): CancellationScope => createScope(withoutTimers(time)) : undefined
    const loan = isShared ? undefined : { renew }
    const extent = new Extent(enclosing, { cancellation: scope, loan })
    let isOver = false
    const end = (answer: () => Settling<Result>): void => {
      if (isOver) return
      isOver = true
      try {
        resolve(answer())
      } catch (error) {
        // A faulty clock can keep the extent from closing, and nothing else would end the wait.
        reject(error)
      }
    }
    const finish = (answer: Waited<T> | undefined): void =>
      end(() => {
        // An expired deadline wins over an answer even if its timer has yet to fire.
        // An attempt alone in the extent checked that as it settled.
        const interrupted = isShared || answer === undefined ? extent.interrupted : undefined
        extent.close()
        if (interrupted) return complete({ interrupted })
        return answer ? complete(answer) : fail(new Error('Expected an interrupted scope'))
      })
    const failed = (error: unknown): void =>
      end(() => {
        extent.close()
        return fail(error)
      })
    // Work that stops at once settles before the layers decide whether to repeat it, and an
    // interrupted operation settles before the policies inside it report that they ended.
    const stop = async (): Promise<void> => {
      for (let turn = 0; turn < TURNS_TO_STOP; turn++) await Promise.resolve()
      finish(undefined)
    }
    const interrupt = (): void => {
      if (!isOver && !extent.hasLoanEnded) void stop()
    }
    if (!whenCancelled(scope, interrupt)) {
      void stop()
      return
    }
    try {
      const running = run({ extent, scope }, (result) => finish({ result }))
      if (running instanceof Promise) running.then(undefined, failed)
    } catch (error) {
      failed(error)
    }
  })
}

/**
 * The same clock for a scope whose deadline is checked whenever something reads the scope.
 * Scheduling a timer that nothing waits for could only fail.
 */
function withoutTimers(time: TimeSource): Pick<TimeSource, 'monotonicNow' | 'schedule'> {
  return { monotonicNow: () => time.monotonicNow(), schedule: () => ({ cancel(): void {} }) }
}

function rejectWith(error: unknown): Promise<never> {
  return Promise.reject(error)
}

interface ContinuationOptions extends Pick<DownstreamCall<unknown>, 'invocation' | 'call'> {
  readonly downstream: Layer
  /** Nests policies around `downstream`. Throws if this policy cannot continue through them. */
  readonly nest: (policies: readonly RuntimePolicy[]) => Layer
}

/** Gives one policy invocation its access to the layers below it. */
export function createContinuation({
  invocation,
  call,
  downstream,
  nest,
}: ContinuationOptions): Continuation<unknown> {
  const { history } = invocation.services
  let { canReplaceValues } = downstream

  function proceed(
    select: () => Layer,
    overrides?: ContinuationOverrides,
  ): Promise<ClassifiedOutcome<unknown>> {
    invocation.services.continuedAgain()
    return promised(() => {
      const receive = (outcome: Outcome<unknown>): ClassifiedOutcome<unknown> =>
        Object.freeze(invocation.receive(outcome, overrides?.attributes))
      if (!invocation.isOpen) return receive(rejected(new ContinuationClosedError()))
      const { interrupted } = invocation
      if (interrupted) return receive(interrupted)
      return runDownstream({ invocation, call, layer: select(), overrides }, receive)
    })
  }

  const issue = (outcome: Outcome<unknown>): ClassifiedOutcome<unknown> =>
    Object.freeze(invocation.receive(outcome))

  async function waitForOutstanding(
    limits: WaitLimits = {},
  ): Promise<ClassifiedOutcome<unknown> | undefined> {
    if (!invocation.isOpen) return issue(rejected(new ContinuationClosedError()))
    const late = await within<
      ClassifiedOutcome<unknown> | undefined,
      Waited<ClassifiedOutcome<unknown> | undefined>
    >(
      { enclosing: invocation, limits, isShared: true },
      {
        run: ({ scope }, settle) => history.lateResult(scope).then(settle),
        complete: (answer) => answer,
      },
    )
    if ('interrupted' in late) return issue(late.interrupted)
    const { result } = late
    if (result === undefined) return undefined
    // The raw value never passed through the transformation this policy sits outside.
    if (canReplaceValues && result.kind === 'success') return undefined
    history.deliverLate(call.delivery)
    return issue(result)
  }

  return Object.freeze(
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
        invocation.isOpen &&
        !invocation.interrupted &&
        history.denial === undefined,
      waitForOutstanding,
    }),
  )
}
