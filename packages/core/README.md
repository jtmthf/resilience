# @resilience/core

One import for running work, composing policies,
[repeating](../policies/README.md#repeat) successful work,
[polling](../policies/README.md#poll) for a condition, recovering with a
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
```

Call it with `fetchGreeting((signal) => fetch(url, { signal }))`. Tests can pass a `runtime` with
virtual time and fixed randomness to check the exact timing.

Three calls and their waits take at most 6.3 seconds here, so the deadline is a backstop. It takes
effect if you allow more calls or longer waits, and can expire during a wait.

An operation aborts its signal when it settles, which also ends a Fetch body that is still arriving.
Read the body inside the work, where the limits cover it too.

## HTTP error responses

A Fetch promise rejects when the request fails, but fulfills for any HTTP status. An execution treats
every fulfilled value as a success, so without the classifier above a 503 would end the retry at once.

| Result of a call                 | What the example does                                               |
| -------------------------------- | ------------------------------------------------------------------- |
| Rejected promise                 | Retries, since the default accepts failures of unknown retryability |
| No complete reply in two seconds | Retries, since the default accepts attempt timeouts                 |
| Fulfilled with 503               | Retries, because the classifier marks it as retryable               |
| Fulfilled with 404               | Returns the reply without another call                              |

Classifying a reply never changes it. If the last call also gets a 503, the caller receives that
reply rather than an error, so check `status` as usual. A `when` predicate on
[`retry`](../policies/README.md#retry) can also select replies, but it replaces the whole default
decision, while a classifier adds to it.

Declaring the work `readOnly()` is what allows another call. With `nonIdempotent()`, the same pipeline
returns the first failure, timeout or 503, because the request might already have taken effect.

## Timeouts and deadlines

`timeout('2s')` returns a policy that can run work directly or join a pipeline. The work should pass
`signal` on so that it stops when the time runs out.

```ts
import { timeout } from '@resilience/core'

const greeting = await timeout('2s').execute(async ({ signal }) => {
  const response = await fetch(url, { signal })
  return response.text()
})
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
