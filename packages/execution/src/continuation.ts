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
import { Extent, type Loan } from './extent.js'
import type {
  CallingPolicy,
  Complete,
  JoinedAttempt,
  Layer,
  LayerCall,
  PriorLimit,
  RuntimePolicy,
} from './layer.js'
import { rejected, type Interrupted, type Outcome } from './outcome.js'
import type {
  Continuation,
  ContinuationOverrides,
  ShouldRepeatOptions,
  WaitLimits,
} from './policy.js'
import { ContinuationClosedError } from './rejection.js'
import { promised, type Settling } from './settling.js'
import { endInterruptedWait } from './turns.js'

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
      complete: (answer) => completeLimited({ invocation, delivery, answer }, complete),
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

/**
 * Bounds a wait by a new extent, which ends with it. An interruption beats any
 * result. Whatever `run` started can outlive the wait.
 */
function within<T, Result>(
  { enclosing, limits: { signal, deadline }, isShared }: Bounds,
  { run, complete, fail = rejectWith }: Bounded<T, Result>,
): Promise<Result> {
  // Without anything that could interrupt it, the policy has nothing to pass on.
  const { canStopCalls } = enclosing
  const { time } = enclosing.services.runtime
  const createScope = (source: Pick<TimeSource, 'monotonicNow' | 'schedule'>): CancellationScope =>
    createCancellationScope({
      parent: canStopCalls ? enclosing.cancellation : undefined,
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
  const canRenew = canStopCalls || signal !== undefined
  const renew = canRenew ? (): CancellationScope => createScope(withoutTimers(time)) : undefined
  return new Promise<Result>((resolve, reject) => {
    const wait = new LimitedWait<T, Result>(
      { enclosing, scope, isShared, renew },
      { complete, fail, resolve, reject },
    )
    if (!wait.follow()) return
    try {
      const running = run({ extent: wait.extent, scope }, (result) => wait.finish({ result }))
      if (running instanceof Promise)
        running.then(undefined, (error: unknown) => wait.failed(error))
    } catch (error) {
      wait.failed(error)
    }
  })
}

interface BoundScope extends Pick<Bounds, 'enclosing' | 'isShared'>, Loan {
  readonly scope: CancellationScope
}

interface Ending<T, Result> extends Pick<Bounded<T, Result>, 'complete'> {
  readonly fail: (error: unknown) => Settling<Result>
  readonly resolve: (result: Settling<Result>) => void
  readonly reject: (error: unknown) => void
}

/** The extent of a wait and the ways in which it can end, of which only the first counts. */
class LimitedWait<T, Result> {
  readonly extent: Extent
  readonly #scope: CancellationScope
  readonly #isShared: boolean
  readonly #ending: Ending<T, Result>
  #isOver = false

  constructor({ enclosing, scope, isShared, renew }: BoundScope, ending: Ending<T, Result>) {
    const loan = isShared ? undefined : { renew }
    this.extent = new Extent(enclosing, { cancellation: scope, loan })
    this.#scope = scope
    this.#isShared = isShared
    this.#ending = ending
  }

  /** Ends the wait once its scope is interrupted. Returns false if it already was. */
  follow(): boolean {
    const isActive = whenCancelled(this.#scope, () => {
      if (!this.#isOver && !this.extent.hasLoanEnded) this.#stop()
    })
    if (!isActive) this.#stop()
    return isActive
  }

  /** Ends the wait with a result, unless an interruption of the scope beats it. */
  finish(answer: Waited<T> | undefined): void {
    if (this.#isOver) return
    this.#isOver = true
    const { complete, fail, resolve, reject } = this.#ending
    try {
      // An expired deadline wins over an answer even if its timer has yet to fire.
      // An attempt alone in the extent checked that as it settled.
      const interrupted =
        this.#isShared || answer === undefined ? this.extent.interrupted : undefined
      this.extent.close()
      if (interrupted) resolve(complete({ interrupted }))
      else resolve(answer ? complete(answer) : fail(new Error('Expected an interrupted scope')))
    } catch (error) {
      // A faulty clock can keep the extent from closing, and nothing else would end the wait.
      reject(error)
    }
  }

  failed(error: unknown): void {
    if (this.#isOver) return
    this.#isOver = true
    const { fail, resolve, reject } = this.#ending
    try {
      this.extent.close()
      resolve(fail(error))
    } catch (cause) {
      reject(cause)
    }
  }

  #stop(): void {
    void endInterruptedWait(() => this.finish(undefined))
  }
}

interface LimitedJoin extends Omit<DownstreamCall<unknown>, 'overrides' | 'fail'> {
  readonly limit: PriorLimit
}

/** Enters the layer below a policy whose limit already applies to the work that is running. */
export function joinWithin<Result>(
  { invocation, call, layer, limit: { scope, resolve, reject } }: LimitedJoin,
  complete: Complete<Result>,
): JoinedAttempt<Result> {
  const { services } = invocation
  const { attributes, attemptType } = call
  const delivery = new AttemptDelivery(call.delivery)
  const wait = new LimitedWait<Outcome<unknown>, Result>(
    { enclosing: invocation, scope, isShared: false },
    {
      complete: (answer): Settling<Result> =>
        completeLimited({ invocation, delivery, answer }, complete),
      fail: rejectWith,
      resolve,
      reject,
    },
  )
  const { attempt, settle } = layer.join<void>(
    { services, caller: invocation, attributes, attemptType, extent: wait.extent, delivery },
    (result) => wait.finish({ result }),
  )
  // The work may already have the signal, which makes the scope one that the attempt has to end.
  attempt.borrowCancellation()
  wait.follow()
  return {
    attempt,
    receiver: 'limit',
    settle(outcome): void {
      try {
        void settle(outcome)
      } catch (error) {
        wait.failed(error)
      }
    },
  }
}

interface LimitedAnswer {
  readonly invocation: Invocation
  readonly delivery: AttemptDelivery<unknown>
  readonly answer: Waited<Outcome<unknown>>
}

function completeLimited<Result>(
  { invocation, delivery, answer }: LimitedAnswer,
  complete: Complete<Result>,
): Settling<Result> {
  if ('result' in answer) return complete(answer.result)
  const { history, lastOutcomes } = invocation.services
  // The interruption replaced any result that an inner policy already held.
  history.abandon(delivery.result)
  return complete(lastOutcomes.endCall(answer.interrupted, invocation))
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
