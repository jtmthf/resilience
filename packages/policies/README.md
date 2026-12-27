# @resilience/policies

Built-in policies for `@resilience/execution`, its only direct peer. `@resilience/core` re-exports
them. Each one is an immutable pipeline that can run work directly, be shared by simultaneous
operations or be nested with `compose()`. An optional `instance` tells apart policies of the same
kind.

## Fallback

`fallback` replaces an unsuccessful outcome with a constant or the result of a provider. This one
reads a cache, then settles for a constant if the cache fails too. The compatibility suite runs
[the same example](../../fixtures/compat/tests/fallback-example.ts) on every supported host.

```ts
import { compose, fallback } from '@resilience/core'

interface Sources {
  readonly load: () => string
  readonly cache: () => Promise<string>
}

export function readPlan({ load, cache }: Sources): Promise<string> {
  const pipeline = compose(
    fallback('free'),
    fallback(() => cache()),
  )
  return pipeline.execute(load)
}
```

The result type widens to include the fallback, so `fallback(null).execute(readUser)` resolves to
`User | null`. A provider receives the classified outcome and the execution context, and can return
a value or a promise. If it throws or rejects, its original error becomes the failure.

A function is always treated as a provider, even if its static type hides that it is one. To supply one as the value, use
`fallbackValue(callback)`.

### What it replaces

| Downstream outcome                           | Default      |
| -------------------------------------------- | ------------ |
| Application failure                          | Replaced     |
| Failure or rejection supplied by a policy    | Replaced     |
| Timeout of a downstream call                 | Replaced     |
| Success, including one classified as failure | Passed along |
| Refusal to repeat work unsafely              | Passed along |
| Unexpected policy exception                  | Passed along |
| Cancellation                                 | Passed along |

Pass `when` to decide instead. It sees every classified outcome, including a successful one, and
can be asynchronous. A Fetch promise fulfills for an HTTP error, for example:

```ts
import { fallback } from '@resilience/core'

const offlinePage = fallback(() => new Response('Try again soon'), {
  when: (outcome) =>
    outcome.kind === 'failure' ||
    (outcome.kind === 'success' &&
      outcome.value instanceof Response &&
      outcome.value.status === 503),
})
const page = await offlinePage.execute(({ signal }) => fetch('https://example.com', { signal }))
```

An exception from `when` is a policy exception, which an outer fallback passes along by default.

### Limits and child work

Only the policies around a fallback govern its callbacks. A fallback outside a timeout but inside a
deadline has whatever remains of the deadline. If the operation is cancelled or runs out of time,
the caller receives that interruption and neither callback is called. An interruption also ends the
wait for a pending callback, and the operation reaches quiescence once that callback finishes.

Forward `context.signal` to cancellable work, or start a child operation, which inherits the
cancellation and deadline:

```ts
import { execute, fallback } from '@resilience/core'

declare function readReplica(signal: AbortSignal): Promise<string>

const replica = fallback((_outcome, context) =>
  execute(({ signal }) => readReplica(signal), { parent: context, name: 'read-replica' }),
)
```

### Events

Each event carries the usual operation and policy identifiers. Its payload is
`{ recovered }`, the kind of outcome being replaced, and never a value or error.

| Event                              | Meaning                        |
| ---------------------------------- | ------------------------------ |
| `policy.custom.fallback.selected`  | The outcome will be replaced   |
| `policy.custom.fallback.succeeded` | The value is available         |
| `policy.custom.fallback.failed`    | The provider threw or rejected |

A provider that is interrupted reports neither of the last two.
