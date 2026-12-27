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
} from '@resiliencejs/core'

// Ten seconds in total, including the waits. Each attempt gets its own two seconds.
// By default, retry makes up to three calls and its backoff starts at 100 ms.
const pipeline = compose(deadline('10s'), retry(), timeout('2s'))

interface Reply {
  readonly status: number
  readonly body: string
}

// Fetch fulfills for an HTTP error, so say which replies are worth another call.
const overloaded: OutcomeClassifier<Reply> = (outcome) =>
  outcome.kind === 'success' && outcome.value.status === 503
    ? { retryability: 'retryable', failureCategory: 'overload' }
    : undefined

export function fetchGreeting(
  send: (signal: AbortSignal) => Promise<Pick<Response, 'status' | 'text'>>,
  runtime?: Partial<ExecutionRuntime>,
): Promise<Reply> {
  const greeting = operation(async ({ signal }) => {
    const response = await send(signal)
    // Read the body here. The signal ends with the operation, and so would the body.
    return { status: response.status, body: await response.text() }
  }, readOnly())
  return pipeline.execute(greeting, { classifiers: [overloaded], runtime })
}
