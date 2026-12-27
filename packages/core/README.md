# @resilience/core

One import for running work, composing policies, recovering with a
[fallback](../policies/README.md#fallback) and spacing repetitions. It depends only on other
`@resilience` packages and type-checks with ECMAScript declarations alone.

This policy retries a read-only operation at most twice, backing off between calls. The
compatibility suite runs [the same example](../../fixtures/compat/tests/core-example.ts) on every
supported host.

```ts
import { compose, definePolicy, Duration, exponential, fullJitter } from '@resilience/core'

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

const pipeline = compose(retrying)

export function fetchGreeting(request: (attempt: number) => string): Promise<string> {
  return pipeline.execute(({ attempt }) => request(attempt.number), {
    semantics: { kind: 'read-only' },
  })
}
```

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
