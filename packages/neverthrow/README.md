# @resiliencejs/neverthrow

Run a policy or pipeline over work that returns a [neverthrow](https://github.com/supermacro/neverthrow)
`Result`, and get a `Result` back.

Install with `npm install @resiliencejs/neverthrow @resiliencejs/core neverthrow` and use ESM imports.

```ts
import { compose, deadline, readOnly, retry, timeout } from '@resiliencejs/core'
import { ExhaustedError, executeResult, TimedOutError } from '@resiliencejs/neverthrow'
import type { ResultAsync } from 'neverthrow'

export interface User {
  readonly name: string
}

type LoadError = { readonly kind: 'not-found' } | { readonly kind: 'unavailable' }

const pipeline = compose(deadline('10s'), retry(), timeout('2s'))

export async function greet(
  load: (signal: AbortSignal) => ResultAsync<User, LoadError>,
): Promise<string> {
  const result = await executeResult(({ signal }) => load(signal), {
    pipeline,
    semantics: readOnly(),
    retryable: (error) => error.kind === 'unavailable',
  })
  return result.match(
    (user) => `Hello, ${user.name}`,
    (error) => {
      if (TimedOutError.is(error)) return 'That took too long'
      if (ExhaustedError.is(error)) return 'Try again later'
      return 'kind' in error ? 'Who is that?' : 'Something went wrong'
    },
  )
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/neverthrow-example.ts)
runs on every supported host.

The work can return a `Result`, a `ResultAsync` or a promise of a `Result`, and can be declared with
`operation`. `retryable` is required, because many `err`s are final answers and retrying them all
would hide that. The other options are those of `execute` in core, and `semantics` is required
whenever core requires it.

## What the caller receives

| How the operation ends                                        | Result                                               |
| ------------------------------------------------------------- | ---------------------------------------------------- |
| The pipeline returns a value                                  | `ok` with that value, even if a fallback supplied it |
| An `err` that no retry gave up on                             | The same `err`                                       |
| A retry or poll runs out of calls                             | `err` with an `ExhaustedError`                       |
| Another call would be unsafe                                  | `err` with an `UnsafeToRepeatError` and its `reason` |
| A timeout or deadline ends the operation                      | `err` with a `TimedOutError`                         |
| Cancellation                                                  | Rejects with the original reason                     |
| The work, a policy or `retryable` throws, or a policy refuses | Rejects with the original error                      |

Each of the three errors has a `lastErr`, which is `{ error }` for the last `err` that arrived in
time, or undefined if there was none. Their `cause` is the underlying error from core, if there is
one, or the error that retry's `exhaustion` option supplied. Recognize them with their static `is`
guards.

An exception stays an exception. If the work throws and retries run out, the promise rejects.

## How policies see an err

Policies receive the value inside an `ok`. They see an `err` as a failure whose error is a
`ResultError`, so it ends a `repeat` or `poll`, and `aggregateErrors()` collects it.

**A `fallback` replaces every `err` by default, including those that are not retryable.** Use `when`
to keep the ones that are answers:

```ts
import { fallback } from '@resiliencejs/core'
import { ResultError } from '@resiliencejs/neverthrow'

const cached = fallback(loadFromCache, {
  when: (outcome) =>
    outcome.kind === 'failure' &&
    !(ResultError.is(outcome.error) && outcome.error.error === 'not-found'),
})
```

A `when` predicate on `retry` replaces the decision that `retryable` made, as it replaces any other
classification in core. Repetition safety still applies.
