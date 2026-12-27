import { compose, type Pipeline, type Policy } from '@resilience/execution'

/**
 * A policy that can also run work directly. Each of its methods behaves like
 * the same method of `compose(policy)`.
 */
export interface ExecutablePolicy<Added = never>
  extends Policy<Added>, Pick<Pipeline<Added>, 'start' | 'execute' | 'executeOutcome'> {}

/** @throws {TypeError} if the policy's instance is not a string. */
export function executable<Added>(policy: Policy<Added>): ExecutablePolicy<Added>
export function executable(policy: Policy<unknown>): ExecutablePolicy<unknown> {
  requireInstance(policy.instance)
  // Composing one policy adds exactly the values it supplies, but TypeScript cannot
  // resolve the result of compose() while Added is generic.
  const { start, execute, executeOutcome } = compose(policy)
  return Object.freeze({ ...policy, start, execute, executeOutcome })
}

/** @throws {TypeError} if the instance is present but not a string. */
export function requireInstance(instance: unknown): void {
  if (instance !== undefined && typeof instance !== 'string') {
    throw new TypeError('Expected the policy instance to be a string')
  }
}
