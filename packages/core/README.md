# @resilience/core

One import for running work, composing policies, recovering with a
[fallback](../policies/README.md#fallback) and spacing repetitions. It depends only on other
`@resilience` packages and type-checks with ECMAScript declarations alone.

This pipeline gives a read-only operation ten seconds in total. It retries at most twice, backing off
between calls, and limits each attempt to two seconds. The compatibility suite runs [the same example](../../fixtures/compat/tests/core-example.ts) on every
supported host.

```ts
import {
  compose,
  deadline,
  definePolicy,
  Duration,
  exponential,
  fullJitter,
  timeout,
} from '@resilience/core'

const backoff = exponential(Duration.milliseconds(1)).jittered(fullJitter()).limit(2)

const retrying = definePolicy({
  name: 'retrying',
  async wrap({ runtime, signal }, next) {
    const driver = backoff.driver(runtime)
    let outcome = await next()
    while (next.shouldRepeat(outcome, { retryUnknown: true })) {
      const decision = driver.next(undefined)
      if (decision.type === 'stop') break
      await runtime.time.sleep(decision.delay, signal)
      outcome = await next({ attemptType: 'retry' })
    }
    return outcome
  },
})

// Ten seconds in total, including the waits. Each attempt gets its own two seconds.
const pipeline = compose(deadline('10s'), retrying, timeout('2s'))

type Request = (attempt: number, signal: AbortSignal) => string | Promise<string>

export function fetchGreeting(request: Request): Promise<string> {
  return pipeline.execute(({ attempt, signal }) => request(attempt.number, signal), {
    semantics: { kind: 'read-only' },
  })
}
```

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
