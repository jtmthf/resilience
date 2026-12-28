# Running an operation with @resiliencejs/core

Start with [fetchGreeting](../fixtures/compat/tests/core-example.ts). It imports everything from
`@resiliencejs/core`. Give it a function that sends the request, such as
`fetchGreeting((signal) => fetch(url, { signal }))`. Read the body inside the operation because
its signal ends when the work settles.

Each linked TypeScript example is the source compiled and run by the
[portable tests](../fixtures/compat/tests/core.portable.test.ts). From the workspace root after
[setup](../CONTRIBUTING.md#getting-started), run:

```sh
pnpm exec turbo run typecheck --filter=@fixture/compat
pnpm exec turbo run test --filter=@fixture/compat -- tests/core.portable.test.ts
```

## Budget the whole request

Read `compose(deadline('10s'), retry(), timeout('2s'))` from the outside in.
The deadline covers the logical operation, including backoff. Each of up to three attempts
gets a fresh two-second timeout. Move the timeout outside retry and the attempts and waits
share those two seconds. A deadline measures from operation start even if entered later.

Fetch fulfills for HTTP errors. Without classification, a 503 ends the retry as a success.
The greeting classifier marks 503 as retryable while preserving the default handling of
rejected requests and attempt timeouts. A 404 returns immediately. At exhaustion the caller
gets the last outcome, so check the status even after retries. With a fixed jitter sample
of 0.5 and three unanswered calls, the test observes starts at 0, 2050 and 4150 ms and
a timeout at 6150 ms.

## Decide whether another call is safe

Retry, repeat and poll require an explicit guarantee. Bind it once with
`operation(work, readOnly())` as in the greeting, or supply `semantics` at execution.
Each execution has its own identity. Choose according to the effect of the work.

| Declaration            | What you promise                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| `readOnly()`           | Reads can run again and may overlap by default.                                               |
| `idempotent()`         | Repeating the effect is safe. Overlap needs a separate guarantee.                             |
| `keyedIdempotent(key)` | The application persists and sends the same key each time and the dependency deduplicates it. |
| `nonIdempotent()`      | A second effect would be unsafe. An uncertain first effect blocks repetition.                 |

A timeout stops waiting. Work that ignores its signal can still finish. In
[pay](../fixtures/compat/tests/outstanding-example.ts), a payment times out at five seconds.
By default retry suppresses an unsafe overlap. With `onOutstanding: 'wait'`, the caller
receives the receipt at eight seconds after just one submission. An outer deadline bounds
that wait. Use `start()` and its handle's `outstandingWork` to track unfinished work.

For a long-lived worker, [loadConfig](../fixtures/compat/tests/retry-example.ts) takes a
shutdown signal and forwards the attempt signal to the dependency. Aborting the controller
interrupts backoff with the original reason. Always give unlimited loops a way to stop.

## Count the calls at the dependency

[readCatalog](../fixtures/compat/tests/catalog-example.ts) demonstrates retry amplification.
An outer retry makes two calls to a client that itself tries three times. During an outage
one read can hit the dependency **six times**. Check client defaults and put retries in
one layer where possible. The example uses immediate retries for counting. Use backoff
with jitter to spread real traffic.

The custom policy between the layers calls `next()` once, emits the outcome kind with
`context.emitEvent` and returns the outcome unchanged. Its observer sees three
`attempt.started` events followed by one `policy.custom.catalog.finished`, then the same
sequence again. In this example all six attempts invoke the dependency. Measure actual
traffic where you send requests. Cancellation at `attempt.started` can still prevent the
work from running. The SDK ignores observer return values, but an observer can abort an
external controller. Settlement events omit application data by default.
Keep custom payloads small and avoid emitting sensitive values.

## Choose what happens next

- [Repeat](../fixtures/compat/tests/repeat-example.ts) continues after success. Delete
  batches until one is empty. A failure stops the loop.
- [Poll](../fixtures/compat/tests/poll-example.ts) waits for a condition. Each job status
  check can retry a failed read. After 30 unsatisfied observations the example uses
  `PollingExhaustedError` to report the last status.
- When time runs out during a retry or poll, `RepetitionTimeoutError` carries the
  [last outcome](../packages/policies/README.md#the-last-outcome-before-a-timeout) as
  `lastOutcome`. The poll example uses it to report the last status after two minutes.
- [Fallback](../fixtures/compat/tests/fallback-example.ts) tries the cache after a failed
  plan lookup and returns the free plan if the cache also fails. Put fallback outside
  retry to recover once after exhaustion.
- [When](../fixtures/compat/tests/conditional-example.ts) chooses a branch by operation
  name. Exports get 30 seconds. Previews get two seconds and can return an empty report.

## Bound retained history

Retry normally discards delivered errors. [readReplica](../fixtures/compat/tests/retry-example.ts)
opts into `aggregateErrors()` for three calls. Repeat returns the final value by default.
[The sampling examples](../fixtures/compat/tests/repeat-example.ts) collect all five measurements
with `collect: true`, keep only the last three lines with `collect: { limit: 3 }`, or use
`reduce` to count rows incrementally. Full collection requires a finite count. On unlimited
runs, aggregating errors or recording every event can still grow without bound. Prefer
counters or bounded buffers. Outstanding attempts can also retain resources until they settle.

## Run work that returns a Result

Core takes a neverthrow `err` for a success, so a retry stops at the first one. Run such work with
`executeResult` from [`@resiliencejs/neverthrow`](../packages/neverthrow/README.md) as
[greet](../fixtures/compat/tests/neverthrow-example.ts) does. State which `err`s are `retryable`.
"Not found" then returns at once, while an unavailable service is tried again.

Running out of attempts or time returns an `err` with an `ExhaustedError` or a `TimedOutError`, whose
`lastErr` says what the work last returned. Cancellation and exceptions still reject. A `fallback`
replaces every `err`, even "not found", unless its `when` predicate excludes it.
