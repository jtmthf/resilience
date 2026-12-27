# @resilience/core

One import for running work, composing policies, recovering with a
[fallback](../policies/README.md#fallback), choosing policies
[from context](../policies/README.md#conditional-policies) and spacing repetitions. It depends only on other
`@resilience` packages and type-checks with ECMAScript declarations alone.

This pipeline gives a read-only request ten seconds in total. It makes up to three calls, backing off
between them, and limits each one to two seconds. The compatibility suite runs
[the same example](../../fixtures/compat/tests/core-example.ts) on every supported host.

```ts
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
```

Call it with `fetchGreeting((signal) => fetch(url, { signal }))`. Tests can pass a `runtime` with
virtual time and fixed randomness to check the exact timing.

## HTTP error responses

A Fetch promise rejects when the request fails, but fulfills for any HTTP status. An execution treats
every fulfilled value as a success, so without the classifier above a 503 would end the retry at once.

| Result of a call           | What the example does                                        |
| -------------------------- | ------------------------------------------------------------ |
| Rejected promise           | Retries, since the default accepts failures of unknown cause |
| No response in two seconds | Retries, if the total budget allows                          |
| Fulfilled with 503         | Retries, because the classifier marks it as retryable        |
| Fulfilled with 404         | Returns the response without another call                    |

Classifying a response never changes it. If the last call also gets a 503, the caller receives that
response rather than an error, so check `response.ok` as usual. A `when` predicate on
[`retry`](../policies/README.md#retry) can also select responses, but it replaces the whole default
decision, while a classifier adds to it.

The limits cover the work you pass in. To include reading the body, read it there as well.

Declaring the work `readOnly()` is what allows another call. With `nonIdempotent()`, the same pipeline
returns the first failure or timeout, because the request might already have taken effect.

## Timeouts and deadlines

`timeout('2s')` returns a policy that can run work directly or join a pipeline. The work should pass
`signal` on so that it stops when the time runs out.

```ts
import { timeout } from '@resilience/core'

const response = await timeout('2s').execute(({ signal }) => fetch(url, { signal }))
```

`deadline('10s')` works the same way but measures from the start of the operation. Placed outside
a retry, it covers every attempt and the waits between them. See
[`@resilience/policies`](../policies/README.md) for the difference, inherited deadlines and work that
ignores its signal.

## What it includes

[`src/index.ts`](src/index.ts) lists every export. They are the same values and types as in the
packages that define them, so code can mix core with direct imports.

Import these from their own packages:

| Need                                                               | Package                                                   |
| ------------------------------------------------------------------ | --------------------------------------------------------- |
| Cancellation scopes                                                | `@resilience/cancellation`                                |
| Classification and repetition checks, operation storage            | `@resilience/execution`                                   |
| Individual lifecycle event types                                   | `@resilience/execution`                                   |
| Timer contracts and timelines for implementing a `TimeSource`      | `@resilience/time`                                        |
| The host clock and timers, which executions already use by default | `@resilience/time/system`                                 |
| Virtual time, reproducible randomness and recording observers      | The `testing` entry point of time, schedule and execution |

[ADR 0015](../../docs/adr/0015-bound-core-to-portable-execution.md) explains what belongs in core.
