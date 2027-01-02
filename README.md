# Resilience

Resilience is a TypeScript library for retrying failed operations, limiting how long they can take, and polling for results. You decide which operations are safe to repeat. The library checks that promise before each new attempt.

## Getting started

Start with `@resiliencejs/core`. It includes all built-in policies and ships as ESM with TypeScript declarations. See the [runtime and compiler versions](docs/compatibility.md#support-matrix).

Install with `npm install @resiliencejs/core`. To work on the examples from a checkout, follow the [workspace setup](CONTRIBUTING.md#getting-started) and [run the examples](docs/developer-guide.md).

## Retry a read

Suppose a replica is briefly unavailable. Give it up to three attempts, with two seconds per attempt and five seconds for the whole operation.

```js
import { compose, deadline, readOnly, retry, timeout } from '@resiliencejs/core'

const read = compose(deadline('5s'), retry(), timeout('2s'))

let calls = 0
const value = await read.execute(
  () => {
    calls += 1
    if (calls === 1) throw new Error('Replica unavailable')
    return 'ready'
  },
  { semantics: readOnly() },
)

console.log(value, calls) // ready 2
```

Read `compose` from left to right. The deadline covers the entire operation, including the waits between attempts. Each retry gets a fresh timeout. Move `timeout('2s')` to the left of `retry()` to share those two seconds across all attempts.

For a real request, pass the attempt signal to `fetch` and read the body before returning. Fetch fulfills even on HTTP 503. The [HTTP example](packages/core/README.md#http-error-responses) shows how to retry a 503 and return a 404 immediately.

## Can the work run twice?

A timeout stops waiting. The first call might still finish. A second read is usually fine, but a second payment could charge someone twice.

- Use `readOnly()` for reads that can overlap.
- Use `idempotent()` when repeating a completed write has the same effect.
- Use `keyedIdempotent(key)` when your service deduplicates requests and your code sends the same key on each attempt.
- Use `nonIdempotent()` when repeating the effect would be unsafe.

See [how to wait for an outstanding payment](docs/developer-guide.md#decide-whether-another-call-is-safe) and [how to avoid multiplying retries](docs/developer-guide.md#count-the-calls-at-the-dependency).

## Choose a policy

| Goal                                          | Policy                                                   |
| --------------------------------------------- | -------------------------------------------------------- |
| Try again after a transient failure           | [retry](packages/policies/README.md#retry)               |
| Check a job until it finishes                 | [poll](packages/policies/README.md#poll)                 |
| Run successful work again and collect results | [repeat](packages/policies/README.md#repeat)             |
| Recover with a default value                  | [fallback](packages/policies/README.md#fallback)         |
| Select a policy at runtime                    | [when](packages/policies/README.md#conditional-policies) |

## Reference

[Core](packages/core/README.md) is the usual entry point. The individual packages also expose [custom policies and observers](packages/execution/README.md), [built-in policies](packages/policies/README.md), [backoff schedules](packages/schedule/README.md), [clocks and timers](packages/time/README.md), [cancellation scopes](packages/cancellation/README.md), [synchronization primitives](packages/sync/README.md) and [queues, admission gates, drains and graceful shutdown](packages/admission/README.md). For work that returns a neverthrow `Result`, add [`@resiliencejs/neverthrow`](packages/neverthrow/README.md).

For development, see [contributing](CONTRIBUTING.md), [packaging and compatibility](CONTRIBUTING.md#packaging-and-compatibility) and the [roadmap](docs/roadmap.md).

[MIT License](LICENSE)
