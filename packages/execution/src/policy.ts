import type { CancellationScopeOptions } from '@resilience/cancellation'
import type { Deadline, Duration, MonotonicInstant } from '@resilience/time'
import type { Attributes } from './attributes.js'
import type { ClassifiedOutcome } from './classification.js'
import type { ExecutionRuntime, PolicyContext } from './context.js'
import type { AttemptType } from './identity.js'
import type { Outcome } from './outcome.js'
import type { RepetitionEligibility } from './repetition.js'

/** Local changes to the context that the rest of the pipeline receives. */
export interface ContinuationOverrides {
  /** Replaces the inherited attributes downstream, leaving this policy's context unchanged. */
  readonly attributes?: Attributes | undefined
  /**
   * Why this call may invoke the work. Policies downstream inherit it. Without
   * one, the first attempt is `initial` and later ones are `retry`.
   */
  readonly attemptType?: AttemptType | undefined
  /**
   * Limits this call alone. At expiry the call resolves to a timeout and its
   * work is asked to stop, but the operation continues. A deadline no earlier
   * than the policy's own changes nothing.
   */
  readonly deadline?: Deadline | undefined
  /**
   * Cancels this call alone, such as a hedge that is no longer needed. The call
   * resolves to a cancellation with the signal's reason and its work is asked
   * to stop, but the operation and its other calls continue. Work that ignores
   * the request stays outstanding.
   */
  readonly signal?: CancellationScopeOptions['signal']
}

/** The part of a pipeline that a continuation needs. */
interface PolicySequence<P> {
  readonly policies: readonly P[]
}

/** The values that a pipeline accepts from the work and returns to its caller. */
export interface Conversion<Input, Output> {
  readonly accept: (value: Input) => void
  readonly result: Output
}

/**
 * Runs the rest of the pipeline. A context derived with `withAttribute` can be
 * passed directly as the overrides, because its signal and deadline already
 * apply and every other field is ignored.
 *
 * It closes when the promise returned by `wrap`, or by any enclosing policy,
 * settles. Later calls resolve to a rejection and start nothing. Unfinished
 * calls are cancelled, but the operation tracks their work until it finishes.
 *
 * It can be called repeatedly or concurrently. The kernel checks repetition
 * safety each time a call is about to invoke the work, and refuses an unsafe
 * one with an `UnsafeRepetitionError` that no policy can bypass.
 */
export interface Continuation<T> {
  (overrides?: ContinuationOverrides): Promise<ClassifiedOutcome<T>>
  /**
   * Continues through a policy or pipeline chosen during this call, as if it were
   * composed between this policy and the rest of the pipeline. Its policies join the
   * same operation, so attempts keep counting and every limit still applies.
   *
   * Declare `requiresSemantics` on the calling policy if any choice needs it, or the
   * call throws a `TypeError`. The observers of a chosen pipeline are not added to the
   * operation. Pass them to the `observe` method of the enclosing pipeline.
   */
  through(
    layer: Policy | PolicySequence<Policy>,
    overrides?: ContinuationOverrides,
  ): Promise<ClassifiedOutcome<T>>
  through<Added>(
    layer: Policy<Added> | PolicySequence<Policy<Added>>,
    overrides?: ContinuationOverrides,
  ): Promise<ClassifiedOutcome<T | Added>>
  through<Output>(
    layer:
      | TransformPolicy<T, Output>
      | (PolicySequence<Policy<unknown> | TransformPolicy<never, unknown>> & {
          readonly conversion?: Conversion<T, Output>
        }),
    overrides?: ContinuationOverrides,
  ): Promise<ClassifiedOutcome<Output>>
  /**
   * Whether another attempt would be safe right now, without waiting. Check it
   * to return the original outcome instead of a denial. The kernel checks again
   * on every call.
   */
  checkRepetition(): ContinuationEligibility
  /**
   * Whether to repeat the work automatically after this outcome. It must be
   * retryable and another attempt must be safe while this policy is still
   * running, neither cancelled nor out of time.
   */
  shouldRepeat(outcome: ClassifiedOutcome<unknown>, options?: ShouldRepeatOptions): boolean
  /**
   * Waits for attempts of this operation that their calls abandoned, such as
   * one that outlived its call's deadline or cancellation. An attempt that a
   * call is still waiting for is left to that call. Resolves to the actual
   * result of the first to succeed or, once none is outstanding, the last to
   * finish. Success excludes a returned value classified as a failure. Each
   * result is reported to one wait, except that simultaneous waits can share it.
   * The abandoned results that it supersedes are released without being reported.
   *
   * Resolves to undefined when there is nothing to wait for, and to a timeout or
   * cancellation when the wait ends first. The attempts continue regardless.
   *
   * Outside a {@link TransformPolicy} or a policy that supplies values, the wait
   * resolves to undefined for a success, because its value never passed through
   * that policy. The same applies once this policy has continued `through` a policy
   * that can change values. The attempt still counts in `checkRepetition()`.
   */
  waitForOutstanding(limits?: WaitLimits): Promise<ClassifiedOutcome<T> | undefined>
}

/** A {@link RepetitionEligibility} that also explains a denial within the current operation. */
export type ContinuationEligibility =
  | Extract<RepetitionEligibility, { readonly eligible: true }>
  | (Extract<RepetitionEligibility, { readonly eligible: false }> & {
      /**
       * The settled attempt behind the denial. Undefined when the denial concerns an
       * attempt that is still outstanding.
       */
      readonly priorOutcome: ClassifiedOutcome<unknown> | undefined
    })

export interface ShouldRepeatOptions {
  /** Also repeats when retryability is unknown. Never relaxes a safety check. */
  readonly retryUnknown?: boolean | undefined
}

/** Ends a wait sooner than the policy's own cancellation and deadline would. */
export type WaitLimits = Pick<CancellationScopeOptions, 'signal' | 'deadline'>

/**
 * A named rule that wraps the execution of any operation. `Added` is the type of any
 * value it supplies in place of a downstream result, such as a fallback.
 */
export interface Policy<Added = never> {
  readonly transform?: never
  /**
   * Whether the policy can supply a value of its own. {@link definePolicy} requires it
   * alongside `Added`. Without it, an enclosing policy's `waitForOutstanding` can return
   * a late success that this policy never saw.
   */
  readonly suppliesValue?: boolean | undefined
  /**
   * Never present. TypeScript cannot infer `Added` from the generic `wrap` of a type
   * that extends this one, so pipelines infer it from here.
   */
  readonly supplied?: { readonly value: Added }
  /** Require an operation declaration or explicit execution semantics before starting. */
  readonly requiresSemantics?: boolean | undefined
  /** Describes the rule. Several policies can share a name. */
  readonly name: string
  /** Distinguishes this policy from others with the same name. */
  readonly instance?: string | undefined
  /**
   * Runs once per invocation and returns the outcome that the next outer layer
   * receives. If this invocation is cancelled or runs out of time, that layer
   * receives the cancellation or timeout instead. An interrupted wait can throw
   * its reason through `wrap` without counting as a failure.
   */
  wrap<T>(context: PolicyContext, next: Continuation<T>): Promise<Outcome<T | Added>>
  /** Present on a policy made by {@link defineReaction}, for which `wrap` does the same. */
  readonly reaction?: Reaction<Added> | undefined
}

/** One invocation of a {@link Reaction}. Its properties are created when they are first read. */
export interface ReactionCall<T = unknown> {
  readonly context: PolicyContext
  readonly runtime: ExecutionRuntime
  /** Reads the time at which this policy was entered. Call it before anything else happens. */
  readonly enteredAt: () => MonotonicInstant
  /** The calls that the kernel made through `repeat`, if it handed over part way. */
  readonly repetition: Repetition | undefined
  /** Continues again. The call that every reaction starts with has already been made. */
  readonly next: Continuation<T>
}

/** The calls that one invocation of a policy has made, and the pace at which it makes more. */
export interface Repetition {
  /** Calls made so far, including the first. */
  readonly calls: number
  /**
   * The delay before another call, or undefined if there should be none. Once it stops or
   * throws, it does the same every time.
   */
  next(outcome: ClassifiedOutcome<unknown>): Duration | undefined
  /** Counts the next call and returns the wait before it, or undefined if it can follow at once. */
  advance(delay: Duration, signal?: PolicyContext['signal']): Promise<void> | undefined
}

/**
 * A policy that enters its continuation exactly once before it decides anything. The kernel
 * can then run that call without waiting for a promise from the policy.
 */
export interface Reaction<Added = never> {
  /**
   * Whether no application code can see this policy's context or the outcomes it receives.
   * The kernel can then skip recording details that nothing could read.
   */
  readonly isPrivate?: boolean | undefined
  /** Changes what the first call receives. */
  readonly begin?: ((call: ReactionCall) => ContinuationOverrides) | undefined
  /**
   * Decides from the outcome alone, without side effects, and returns undefined to leave the
   * decision to `respond`. It must agree with `respond` and can be called more than once.
   * The kernel skips it while anything observes the operation.
   */
  readonly answer?:
    | (<T>(outcome: ClassifiedOutcome<T>) => Outcome<T | Added> | undefined)
    | undefined
  /**
   * Lets the kernel make further calls itself after a failure of the work that `answer` left
   * undecided, for as long as the repetition gives a delay and the operation can safely run
   * again. It must agree with `respond`, which can take over at any point.
   */
  readonly repeat?: ((runtime: ExecutionRuntime) => Repetition) | undefined
  /** Turns the result of the first call into this policy's outcome. Passes it on by default. */
  readonly respond?:
    | (<T>(
        outcome: ClassifiedOutcome<T>,
        call: ReactionCall<T>,
      ) => Outcome<T | Added> | Promise<Outcome<T | Added>>)
    | undefined
}

type ReactionDefinition<Added> = Omit<Policy<Added>, 'transform' | 'wrap' | 'reaction'> &
  Reaction<Added>

/**
 * Creates an immutable policy from a {@link Reaction}. Prefer {@link definePolicy} unless
 * the policy is entered so often that the cost of its promises matters.
 */
export function defineReaction(
  definition: ReactionDefinition<never> & RequiresSemantics,
): Policy & RequiresSemantics
export function defineReaction<Added = never>(definition: ReactionDefinition<Added>): Policy<Added>
export function defineReaction<Added>(definition: ReactionDefinition<Added>): Policy<Added> {
  const { begin, answer, repeat, respond } = definition
  return Object.freeze({
    name: definition.name,
    suppliesValue: definition.suppliesValue,
    requiresSemantics: definition.requiresSemantics,
    instance: definition.instance,
    reaction: Object.freeze({ begin, answer, repeat, respond, isPrivate: definition.isPrivate }),
    async wrap<T>(context: PolicyContext, next: Continuation<T>): Promise<Outcome<T | Added>> {
      const { runtime } = context
      const call: ReactionCall<T> = {
        context,
        next,
        runtime,
        enteredAt: () => runtime.time.monotonicNow(),
        repetition: undefined,
      }
      const outcome = await next(begin?.({ ...call, next }))
      return respond ? respond(outcome, call) : outcome
    },
  })
}

type OptionalSemantics = {
  readonly requiresSemantics?: false
}

type RequiresSemantics = {
  readonly requiresSemantics: true
}

type SuppliesValue = {
  readonly suppliesValue: true
}

/**
 * Creates an immutable policy, inferring the parameters of `wrap`. A policy that supplies
 * values of its own states their type, as in `definePolicy<null>({ suppliesValue: true, ... })`.
 */
export function definePolicy<Added>(
  definition: Policy<Added> & SuppliesValue & RequiresSemantics,
): Policy<Added> & RequiresSemantics
export function definePolicy<Added>(definition: Policy<Added> & SuppliesValue): Policy<Added>
export function definePolicy(definition: Policy & RequiresSemantics): Policy & RequiresSemantics
export function definePolicy(definition: Policy & OptionalSemantics): Policy & OptionalSemantics
export function definePolicy(definition: Policy): Policy
export function definePolicy(definition: Policy<unknown>): Policy<unknown> {
  // Copies the definition without changing what wrap returns, so each overload holds.
  return Object.freeze({
    name: definition.name,
    suppliesValue: definition.suppliesValue,
    requiresSemantics: definition.requiresSemantics,
    instance: definition.instance,
    wrap: definition.wrap.bind(definition),
  })
}

/** A policy that accepts a specific downstream value and can change its type. */
export interface TransformPolicy<Input, Output> extends Pick<
  Policy,
  'name' | 'instance' | 'requiresSemantics'
> {
  readonly transform: true
  readonly wrap: (context: PolicyContext, next: Continuation<Input>) => Promise<Outcome<Output>>
}

/** Declares both sides of a transformation, including any pass-through values in Output. */
export function defineTransform<Input, Output>(
  definition: Omit<TransformPolicy<Input, Output>, 'transform'> & RequiresSemantics,
): TransformPolicy<Input, Output> & RequiresSemantics
export function defineTransform<Input, Output>(
  definition: Omit<TransformPolicy<Input, Output>, 'transform'> & OptionalSemantics,
): TransformPolicy<Input, Output> & OptionalSemantics
export function defineTransform<Input, Output>(
  definition: Omit<TransformPolicy<Input, Output>, 'transform'>,
): TransformPolicy<Input, Output>
export function defineTransform<Input, Output>(
  definition: Omit<TransformPolicy<Input, Output>, 'transform'>,
): TransformPolicy<Input, Output> {
  return Object.freeze({
    transform: true as const,
    name: definition.name,
    requiresSemantics: definition.requiresSemantics,
    instance: definition.instance,
    wrap: definition.wrap.bind(definition),
  })
}
