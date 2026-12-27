import { compose, type Pipeline, type Policy } from '@resilience/execution'

/**
 * A policy that can also run work directly. Each of its methods behaves like
 * the same method of `compose(policy)`.
 */
export interface ExecutablePolicy
  extends Policy, Pick<Pipeline, 'start' | 'execute' | 'executeOutcome'> {}

export function executable(policy: Policy): ExecutablePolicy {
  const { start, execute, executeOutcome } = compose(policy)
  return Object.freeze({ ...policy, start, execute, executeOutcome })
}
