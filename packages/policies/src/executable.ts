import {
  compose,
  type ExplicitPipeline,
  type Pipeline,
  type Policy,
  type TransformPolicy,
  type TransformPipeline,
} from '@resiliencejs/execution'
import { withReactionOf } from '@resiliencejs/execution/internal'

/**
 * A policy that can also run work directly. Each of its methods behaves like
 * the same method of `compose(policy)`.
 */
export interface ExecutablePolicy<Added = never>
  extends Policy<Added>, Pick<Pipeline<Added>, 'start' | 'execute' | 'executeOutcome'> {}

export interface ExplicitExecutablePolicy
  extends Policy, Pick<ExplicitPipeline<Pipeline>, 'start' | 'execute' | 'executeOutcome'> {
  readonly requiresSemantics: true
}

/** @throws {TypeError} if the policy's instance is not a string. */
export function executable(
  policy: Policy & { readonly requiresSemantics: true },
): ExplicitExecutablePolicy
export function executable<Added>(policy: Policy<Added>): ExecutablePolicy<Added>
export function executable(
  policy: Policy<unknown>,
): ExecutablePolicy<unknown> | ExplicitExecutablePolicy {
  requireInstance(policy.instance)
  // Composing one policy adds exactly the values it supplies, but TypeScript cannot
  // resolve the result of compose() while Added is generic.
  const { start, execute, executeOutcome } = compose(policy)
  return withReactionOf(Object.freeze({ ...policy, start, execute, executeOutcome }), {
    original: policy,
  })
}

/** @throws {TypeError} if the instance is present but not a string. */
export function requireInstance(instance: unknown): void {
  if (instance !== undefined && typeof instance !== 'string') {
    throw new TypeError('Expected the policy instance to be a string')
  }
}

export interface ExplicitExecutableTransform<Input, Output>
  extends
    TransformPolicy<Input, Output>,
    Pick<
      ExplicitPipeline<TransformPipeline<Input, Output>>,
      'start' | 'execute' | 'executeOutcome'
    > {
  readonly requiresSemantics: true
}

/** Adds direct execution while preserving both sides of the transformation.
 * @throws {TypeError} if the policy's instance is not a string.
 */
export function executableTransform<Input, Output>(
  policy: TransformPolicy<Input, Output> & { readonly requiresSemantics: true },
): ExplicitExecutableTransform<Input, Output> {
  requireInstance(policy.instance)
  const { start, execute, executeOutcome } = compose(policy)
  return Object.freeze({ ...policy, start, execute, executeOutcome })
}
