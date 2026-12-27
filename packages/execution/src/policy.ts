import type { CancellationScopeOptions } from '@resilience/cancellation'
import type { Deadline } from '@resilience/time'
import type { Attributes } from './attributes.js'
import type { ClassifiedOutcome } from './classification.js'
import type { PolicyContext } from './context.js'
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
   * Whether another attempt would be safe right now, without waiting. Check it
   * to return the original outcome instead of a denial. The kernel checks again
   * on every call.
   */
  checkRepetition(): RepetitionEligibility
  /**
   * Whether to repeat the work automatically after this outcome. It must be
   * retryable and another attempt must be safe while this policy is still
   * running, neither cancelled nor out of time.
   */
  shouldRepeat(outcome: ClassifiedOutcome<unknown>, options?: RepeatOptions): boolean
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
   * Outside a {@link TransformPolicy}, the wait resolves to undefined for a
   * success, because its value never passed through the transformation. The
   * attempt still counts in `checkRepetition()`.
   */
  waitForOutstanding(limits?: WaitLimits): Promise<ClassifiedOutcome<T> | undefined>
}

export interface RepeatOptions {
  /** Also repeats when retryability is unknown. Never relaxes a safety check. */
  readonly retryUnknown?: boolean | undefined
}

/** Ends a wait sooner than the policy's own cancellation and deadline would. */
export type WaitLimits = Pick<CancellationScopeOptions, 'signal' | 'deadline'>

/** A named rule that wraps the execution of any operation. */
export interface Policy {
  readonly transform?: never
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
  wrap<T>(context: PolicyContext, next: Continuation<T>): Promise<Outcome<T>>
}

interface OptionalSemantics {
  readonly requiresSemantics?: false
}

interface RequiresSemantics {
  readonly requiresSemantics: true
}

/** Creates an immutable policy, inferring the parameters of `wrap`. */
export function definePolicy(definition: Policy & RequiresSemantics): Policy & RequiresSemantics
export function definePolicy(definition: Policy & OptionalSemantics): Policy & OptionalSemantics
export function definePolicy(definition: Policy): Policy
export function definePolicy(definition: Policy): Policy {
  return Object.freeze({
    name: definition.name,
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
