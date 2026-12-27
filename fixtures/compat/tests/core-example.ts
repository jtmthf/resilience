// The example in packages/core/README.md, run on every supported host.
import {
  compose,
  deadline,
  operation,
  readOnly,
  retry,
  timeout,
  type ExecutionRuntime,
  type OutcomeClassifier,
} from '@resilience/core'

// Ten seconds in total, including the waits. Each attempt gets its own two seconds.
// By default, retry makes up to three calls and its backoff starts at 100 ms.
const pipeline = compose(deadline('10s'), retry(), timeout('2s'))

// Fetch fulfills for an HTTP error, so say which responses are worth another call.
const overloaded: OutcomeClassifier<Response> = (outcome) =>
  outcome.kind === 'success' && outcome.value.status === 503
    ? { retryability: 'retryable', failureCategory: 'overload' }
    : undefined

export function fetchGreeting(
  send: (signal: AbortSignal) => Promise<Response>,
  runtime?: Partial<ExecutionRuntime>,
): Promise<Response> {
  const greeting = operation(({ signal }) => send(signal), readOnly())
  return pipeline.execute(greeting, { classifiers: [overloaded], runtime })
}
