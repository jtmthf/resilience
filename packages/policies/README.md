# @resilience/policies

Built-in policies for [`@resilience/execution`](../execution/src/index.ts). Each one can run work
directly or join a pipeline, and can be shared by concurrent operations.
[`@resilience/core`](../core/README.md) re-exports them.

## Timeout

```ts
import { compose } from '@resilience/execution'
import { timeout } from '@resilience/policies'

const work = ({ signal }: { signal: AbortSignal }) => fetch('https://example.com', { signal })

// Run work directly.
const response = await timeout('2s').execute(work)

// Or place it in a pipeline, with an identifier for lifecycle events.
const pipeline = compose(timeout('10s'), timeout('2s', { instance: 'request-timeout' }))
const outcome = await pipeline.executeOutcome(work)
if (outcome.kind === 'timeout') console.log(outcome.error)
```

- The duration is a `Duration` or [duration text](../time/src/duration.ts). Invalid configuration
  throws when the policy is created.
- The budget starts at each entry to the policy. A retry outside the timeout gives every attempt a
  fresh budget, while a timeout outside the retry covers all attempts and the waits between them.
- An earlier inherited deadline still applies, and a cancellation that came first keeps its reason.
- `timeout('0s')` times out without starting anything downstream.

A timeout asks work to stop through `signal` but cannot force it to. The caller receives the timeout
at once, even if the work continues. Use `start()` to follow that work: `outstandingWork` counts it
and `quiescence` resolves once it has finished and released its resources.
