import type { Attributes } from './attributes.js'
import type { ClassifiedOutcome } from './classification.js'
import type { PolicyContext } from './context.js'
import type { Outcome } from './outcome.js'

/** Local changes to the context that the rest of the pipeline receives. */
export interface ContinuationOverrides {
  /** Replaces the inherited attributes downstream, leaving this policy's context unchanged. */
  readonly attributes?: Attributes | undefined
}

/**
 * Runs the rest of the pipeline. A context derived with `withAttribute` can be
 * passed directly as the overrides, because every other field is ignored.
 *
 * It closes when the promise returned by `wrap`, or by any enclosing policy,
 * settles. Later calls resolve to a rejection and start nothing. Until the
 * kernel can check repetition safety, only one call per operation can reach the
 * work.
 */
export type Continuation<T> = (overrides?: ContinuationOverrides) => Promise<ClassifiedOutcome<T>>

/** A named rule that wraps the execution of any operation. */
export interface Policy {
  readonly transform?: never
  /** Describes the rule. Several policies can share a name. */
  readonly name: string
  /** Distinguishes this policy from others with the same name. */
  readonly instance?: string | undefined
  /** Runs once per invocation and returns the outcome that the next outer layer receives. */
  wrap<T>(context: PolicyContext, next: Continuation<T>): Promise<Outcome<T>>
}

/** Creates an immutable policy, inferring the parameters of `wrap`. */
export function definePolicy(definition: Policy): Policy {
  return Object.freeze({
    name: definition.name,
    instance: definition.instance,
    wrap: definition.wrap.bind(definition),
  })
}

/** A policy that accepts a specific downstream value and can change its type. */
export interface TransformPolicy<Input, Output> extends Pick<Policy, 'name' | 'instance'> {
  readonly transform: true
  readonly wrap: (context: PolicyContext, next: Continuation<Input>) => Promise<Outcome<Output>>
}

/** Declares both sides of a transformation, including any pass-through values in Output. */
export function defineTransform<Input, Output>(
  definition: Omit<TransformPolicy<Input, Output>, 'transform'>,
): TransformPolicy<Input, Output> {
  return Object.freeze({
    transform: true as const,
    name: definition.name,
    instance: definition.instance,
    wrap: definition.wrap.bind(definition),
  })
}
