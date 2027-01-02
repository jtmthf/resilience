# @resiliencejs/policies

Built-in policies for [`@resiliencejs/execution`](https://github.com/jtmthf/resilience/blob/main/packages/execution/src/index.ts). Each one can run work
directly or join a pipeline, and can be shared by concurrent operations.
[`@resiliencejs/core`](https://github.com/jtmthf/resilience/blob/main/packages/core/README.md) re-exports them.

## Retry

`retry()` makes up to three calls, including the first. Each invocation has its own limit and
schedule, so nesting two default retries can make nine attempts. Delays use full jitter with a
ceiling that starts at 100 ms and doubles. A custom schedule replaces that backoff.

Declare semantics with [`operation`](https://github.com/jtmthf/resilience/blob/main/packages/core/README.md) or pass them at execution. A fulfilled Fetch
response can still report overload. This predicate retries only those responses and application failures
whose retryability is unknown or retryable.

```ts
import { readOnly, retry } from '@resiliencejs/core'

const request = retry({
  when(outcome) {
    if (outcome.kind === 'success') return outcome.value === 503
    return (
      outcome.kind === 'failure' &&
      outcome.failureSource === 'application' &&
      outcome.classification.retryability !== 'non-retryable'
    )
  },
})
const checkHealth = async ({ signal }: { signal: AbortSignal }) => {
  const { status } = await fetch('https://example.com', { method: 'HEAD', signal })
  return status
}
const status = await request.execute(checkHealth, { semantics: readOnly() })
```

By default, retry considers retryable values, application failures and downstream timeouts.
For failures and timeouts it also accepts unknown retryability. A synchronous or asynchronous
`when` replaces that decision. To add retryable responses to the default instead, use a
[classifier](https://github.com/jtmthf/resilience/blob/main/packages/core/README.md#http-error-responses). Cancellation interrupts work, predicate
evaluation and backoff.

The `policy.custom.retry.scheduled` event reports the local call count and delay. Unsafe repetition
reports `policy.custom.retry.suppressed` with the reason. Reaching `maxAttempts` or the schedule
limit reports `policy.custom.retry.exhausted` if another retry would otherwise run. By default,
both stops preserve the last outcome, including the original error. An enclosing time limit
[reports the last outcome](#the-last-outcome-before-a-timeout) too.

### Retry exhaustion

Use `exhaustion` to turn the final classified outcome into a domain error. The handler can
return an error directly or asynchronously. Throwing or rejecting signals a policy exception.
Suppression, cancellation, an enclosing timeout and ordinary stops skip the handler.

```ts
import { retry } from '@resiliencejs/core'

const read = retry({
  exhaustion({ outcome, attempts }, context) {
    return new Error(`${context.operation.name} ended with ${outcome.kind} after ${attempts} calls`)
  },
})
```

Use `aggregateErrors()` to retain the errors from one invocation in call order. The resulting
`AggregateError` keeps nested aggregates intact. A retryable response contributes no error.
If there are no errors, retry preserves the final outcome.

```ts
import { aggregateErrors, immediate, readOnly, retry } from '@resiliencejs/core'

export function readReplica(load: () => string): Promise<string> {
  const policy = retry({ schedule: immediate(), exhaustion: aggregateErrors() })
  return policy.execute(load, { semantics: readOnly() })
}
```

### Outstanding work

An attempt that ignores its signal can outlive its timeout. Unless the semantics allow overlap, as
`readOnly()` does by default, a retry then stops with the timeout and reports suppression with the
reason `unsafe-overlap`. Pass `onOutstanding: 'wait'` to wait for the attempt instead. The compatibility
suite runs [the same example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/outstanding-example.ts) on every supported host.

```ts
import {
  compose,
  deadline,
  keyedIdempotent,
  retry,
  timeout,
  type ExecutionOptions,
} from '@resiliencejs/core'

// Thirty seconds in total. A payment that outlives its own five seconds might still
// succeed, so wait for its result before deciding whether to submit again.
const pipeline = compose(deadline('30s'), retry({ onOutstanding: 'wait' }), timeout('5s'))

interface Payment {
  readonly orderId: string
  readonly submit: (key: string, signal: AbortSignal) => Promise<string>
}

export function pay(
  { orderId, submit }: Payment,
  { runtime }: Pick<ExecutionOptions, 'runtime'> = {},
): Promise<string> {
  return pipeline.execute(({ signal }) => submit(orderId, signal), {
    semantics: keyedIdempotent(orderId),
    runtime,
  })
}
```

Once the attempt finishes:

- A late success is returned without running the work again, unless `when` or the default decision
  selects it for a retry.
- After a late failure, the timeout remains the outcome. Another call runs only if repetition is now
  safe, so a non-idempotent operation still stops if the effect is uncertain.
- A late success is withheld if a policy inside the retry can change or supply values, since the value
  never passed through it. An idempotent operation then retries, while a non-idempotent one keeps the
  timeout. Place the retry inside a transformation to receive late successes.

The wait also follows the last permitted attempt. It ends early only on cancellation or an enclosing
deadline, so put a `deadline` outside the retry in case the work never finishes. Semantics that allow
overlap never wait.

### Unlimited retries

`maxAttempts: Infinity` removes the call limit. A signal and deadline are both optional.
Schedule limits, repetition safety and the retry predicate still apply. Immediate retries
periodically yield a timer turn through the execution runtime so cancellation and deadlines can run.

For example, a worker can retry once a second until it loads its configuration. Calling
`controller.abort(reason)` on the controller whose signal you pass as `shutdown` interrupts
the wait and signals any active read.

```ts
import { fixed, readOnly, retry } from '@resiliencejs/core'

export function loadConfig(
  read: (signal: AbortSignal) => Promise<string>,
  shutdown: AbortSignal,
): Promise<string> {
  return retry({ maxAttempts: Infinity, schedule: fixed('1s') }).execute(
    ({ signal }) => read(signal),
    { semantics: readOnly(), signal: shutdown },
  )
}
```

Retry keeps no history of delivered errors by default. With `aggregateErrors()` or a
predicate or observer that collects every error, memory can grow without bound.
Keep only the latest few errors or use a finite limit when you need the full history.

## Repeat

`repeat()` calls successful work again and returns the last result, including the one that stopped it.
It can also [collect results](#collect-results) into an array.
It never recovers a failure: the first unsuccessful outcome ends the repetition and reaches the caller
unchanged. Place a [retry](#retry) inside it to recover each call separately. The compatibility suite
runs [the same examples](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/repeat-example.ts) on every supported host.

```ts
import { idempotent, repeat, type ExecutionOptions } from '@resiliencejs/core'

// Each call deletes one batch and reports how many rows it removed.
const untilEmpty = repeat({ until: (deleted) => deleted === 0, interval: '100ms' })

export function purgeExpired(
  deleteBatch: (signal: AbortSignal) => Promise<number>,
  { runtime }: Pick<ExecutionOptions, 'runtime'> = {},
): Promise<number> {
  return untilEmpty.execute(({ signal }) => deleteBatch(signal), {
    semantics: idempotent(),
    runtime,
  })
}
```

Say when to stop with at least one of these. The first to apply wins.

| Option                  | Stops                                                               |
| ----------------------- | ------------------------------------------------------------------- |
| `times`                 | After that many calls, including the first. `Infinity` is no limit. |
| `until(value, context)` | Once it accepts a result                                            |
| `while(value, context)` | Once it no longer accepts a result                                  |
| `schedule`              | When the schedule does, given each result as its input              |

- Use either `until` or `while`. Both can be asynchronous. Neither is consulted after the last call
  that `times` permits, and an exception from one is a policy exception.
- Calls follow each other immediately unless you pass either an `interval` or a `schedule`. The delay
  starts when the previous call finishes and any asynchronous predicate has answered. An interval
  alone never stops, so it needs another option.
- A fulfilled HTTP error is a successful result, so check the value in the predicate or throw from
  the work.

Declare semantics as for a retry. If another call is due but would be unsafe, the outcome is a rejection
with `UnsafeRepetitionError`, so unfinished repetition never looks like success. A successful
`nonIdempotent()` call has taken effect, so work declared that way cannot repeat after it.

Unlimited repetition needs neither a deadline nor a signal, and yields to timers just as
[unlimited retries](#unlimited-retries) do. This worker runs until it is told to shut down:

```ts
import { readOnly, repeat } from '@resiliencejs/core'

export function reportHealth(
  check: (signal: AbortSignal) => Promise<void>,
  shutdown: AbortSignal,
): Promise<void> {
  return repeat({ times: Infinity, interval: '30s' }).execute(({ signal }) => check(signal), {
    semantics: readOnly(),
    signal: shutdown,
  })
}
```

`policy.custom.repeat.scheduled` reports `{ calls, delay }` before each wait, and
`policy.custom.repeat.completed` reports `{ calls }` once the repetition stops successfully. Both count
the calls of this policy invocation, including the first.

### Collect results

`collect` returns an array of the results instead, in the order of their calls and including the one that
stopped the repetition.

```ts
import { readOnly, repeat, type ExecutionOptions } from '@resiliencejs/core'

const semantics = readOnly()
const sampling = repeat({ times: 5, interval: '1s', collect: true })
const following = repeat({
  until: (line) => line === 'done',
  interval: '1s',
  collect: { limit: 3 },
})

/** Measures the latency five times, a second apart. */
export function sampleLatency(
  measure: (signal: AbortSignal) => Promise<number>,
  { runtime }: Pick<ExecutionOptions, 'runtime'> = {},
): Promise<number[]> {
  return sampling.execute(({ signal }) => measure(signal), { semantics, runtime })
}

/** Follows a job for as long as it takes, then returns its last three lines. */
export function lastLines(
  readLine: (signal: AbortSignal) => Promise<string>,
  { runtime }: Pick<ExecutionOptions, 'runtime'> = {},
): Promise<string[]> {
  return following.execute(({ signal }) => readLine(signal), { semantics, runtime })
}
```

| Option                  | Keeps                   | Requires                                |
| ----------------------- | ----------------------- | --------------------------------------- |
| `collect: true`         | Every result            | A finite `times`, which bounds the size |
| `collect: { limit: n }` | The latest `n` or fewer | Any way to stop, even `times: Infinity` |

- A failure, cancellation, expired deadline or refusal to repeat unsafely discards the collected results.
  The caller receives that outcome unchanged. Place a retry inside to recover each call.
- Predicates and schedules still receive one result at a time. A classifier can receive a single result
  or the array.

Running work directly infers the type of the array. A pipeline is built before its work is known, so
state the type of each result there. Work or inner policies that return anything else are then type
errors. Without it, the pipeline returns `unknown[]`.

```ts
import { compose, fallback, readOnly, repeat } from '@resiliencejs/core'

const samples = compose(fallback(null), repeat<number>({ times: 5, collect: true }))
// number[] | null
const latencies = await samples.execute(({ signal }) => measure(signal), { semantics: readOnly() })
```

### Reduce repeated results

Use `reduce` to keep a running summary. Here the last batch deletes zero rows, so the caller gets
the total across all batches instead of the final zero.

```ts
import { idempotent, repeat } from '@resiliencejs/core'

const counting = repeat({
  until: (deleted) => deleted === 0,
  reduce: {
    initial: () => 0,
    step: (total, deleted: number) => total + deleted,
  },
})

export function countDeleted(
  deleteBatch: (signal: AbortSignal) => Promise<number>,
): Promise<number> {
  return counting.execute(({ signal }) => deleteBatch(signal), { semantics: idempotent() })
}
```

`initial(context)` creates an accumulator for each invocation. The type of `deleted` tells
`repeat` what the work must return. Each success goes through `step(accumulator, value)`
before the predicate or schedule sees the original value. Both callbacks can return plain values
or promises. A thrown error or rejection is a policy failure. Any unsuccessful outcome discards
the summary. Choose either `reduce` or `collect`.

## Poll

`poll()` observes at once, then again after each delay until `until` accepts a value, which it returns.
If the condition is still unmet when polling ends, the outcome is a failure with `PollingExhaustedError`,
whereas [`repeat`](#repeat) would return the last result as a success. The compatibility suite runs
[the same example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/poll-example.ts) on every supported host.

```ts
import {
  compose,
  deadline,
  poll,
  PollingExhaustedError,
  readOnly,
  RepetitionTimeoutError,
  retry,
  timeout,
  type ExecutionOptions,
} from '@resiliencejs/core'

type Status = 'queued' | 'running' | 'done'

// Two minutes in total. Each observation gets its own three calls of up to five seconds.
const untilDone = compose(
  deadline('2m'),
  poll({ until: (status) => status === 'done', interval: '2s' }),
  retry(),
  timeout('5s'),
)

export async function waitForJob(
  readStatus: (signal: AbortSignal) => Promise<Status>,
  { runtime, signal }: Pick<ExecutionOptions, 'runtime' | 'signal'> = {},
): Promise<string> {
  try {
    return await untilDone.execute((attempt) => readStatus(attempt.signal), {
      semantics: readOnly(),
      runtime,
      signal,
    })
  } catch (error) {
    if (PollingExhaustedError.is(error))
      return `still ${String(error.lastValue)} after ${error.observations} checks`
    if (RepetitionTimeoutError.is(error) && error.lastOutcome.kind === 'success')
      return `still ${String(error.lastOutcome.value)} when time ran out`
    throw error
  }
}
```

| Option                  | Meaning                                                                     | Default  |
| ----------------------- | --------------------------------------------------------------------------- | -------- |
| `until(value, context)` | Accepts the value that ends polling, synchronously or not                   | Required |
| `maxObservations`       | The most observations, including the first. `Infinity` is no limit.         | 30       |
| `interval`              | A fixed delay, with no jitter                                               | `'1s'`   |
| `schedule`              | Replaces the interval. Given the unmet value, it can also stop the polling. | None     |

A delay starts when the previous observation finishes and `until` has answered, so a slow asynchronous
condition adds to the spacing. `until` also checks the last permitted value, and
an exception from it is a policy exception. Unlimited polling needs neither a deadline nor a signal, and
yields to timers just as [unlimited retries](#unlimited-retries) do.

Each way of ending without an accepted value has its own outcome:

| What happened                                  | Outcome                                                                                 |
| ---------------------------------------------- | --------------------------------------------------------------------------------------- |
| The limit or schedule left the condition unmet | `failure` with `PollingExhaustedError`                                                  |
| An observation was unsuccessful                | That outcome, unchanged                                                                 |
| Another observation is due but would be unsafe | `rejected` with `UnsafeRepetitionError`                                                 |
| An enclosing deadline expired                  | `timeout`, with the [last outcome](#the-last-outcome-before-a-timeout) if there was one |
| The operation was cancelled                    | `cancelled` with the original reason                                                    |

- `PollingExhaustedError` has the code `ERR_POLLING_EXHAUSTED` and carries `lastValue`, `observations` and
  `elapsed`, the time since this policy was entered. The message omits the value, but a logger that prints
  error properties can still disclose it.
- A [fallback](#fallback) recovers exhaustion by default. A retry outside the poll does not repeat it.
- Place a retry inside, as above, to recover each observation separately. It counts as one observation
  however many calls it makes.
- Declare semantics as for a retry. The first attempt of each later observation has the type `repeat`.

`policy.custom.poll.scheduled` reports `{ observations, delay }` before each wait. Polling then ends with
`policy.custom.poll.satisfied` or `policy.custom.poll.exhausted`, which report `{ observations }`. The other
endings report neither.

## Timeout

```ts
import { compose } from '@resiliencejs/execution'
import { timeout } from '@resiliencejs/policies'

const work = async ({ signal }: { signal: AbortSignal }) => {
  const response = await fetch('https://example.com', { signal })
  return response.text()
}

// Run work directly.
const page = await timeout('2s').execute(work)

// Or place it in a pipeline, with an identifier for lifecycle events.
const pipeline = compose(timeout('10s'), timeout('2s', { instance: 'request-timeout' }))
const outcome = await pipeline.executeOutcome(work)
if (outcome.kind === 'timeout') console.log(outcome.error)
```

- The duration is a `Duration` or [duration text](https://github.com/jtmthf/resilience/blob/main/packages/time/src/duration.ts). Invalid configuration
  throws when the policy is created.
- The budget starts at each entry to the policy. A retry outside the timeout gives every attempt a
  fresh budget, while a timeout outside the retry covers all attempts and the waits between them.
- An earlier inherited deadline still applies, and a cancellation that came first keeps its reason.
- `timeout('0s')` times out without starting anything downstream.

A timeout asks work to stop through `signal` but cannot force it to. The caller receives the timeout
at once, even if the work continues. The signal also aborts once the operation settles, so read a Fetch
body inside the work. Use `start()` to follow that work: `outstandingWork` counts it
and `quiescence` resolves once it has finished and released its resources.

## Deadline

`deadline` sets one total budget, measured from the start of the operation. Place it outside a retry
to cap every attempt and the waits between them.

```ts
import { compose, deadline, Deadline, Duration, timeout } from '@resiliencejs/core'
import { systemTimeSource } from '@resiliencejs/time/system'

const work = async ({ signal }: { signal: AbortSignal }) => {
  const response = await fetch('https://example.com', { signal })
  return response.text()
}

// Run work directly.
const page = await deadline('10s').execute(work)

// Ten seconds from operation start, and at most two for each entry to the timeout.
const pipeline = compose(deadline('10s'), timeout('2s'))
const outcome = await pipeline.executeOutcome(work)

// Two operations share a limit that already exists.
const shared = deadline(Deadline.after(Duration.seconds(5), systemTimeSource))
await Promise.all([shared.execute(work), shared.execute(work)])
```

| Policy               | Budget starts at                   | Entering it again         |
| -------------------- | ---------------------------------- | ------------------------- |
| `timeout('2s')`      | Each entry to the policy           | Starts a fresh budget     |
| `deadline('10s')`    | The start of each operation        | Continues the same budget |
| `deadline(existing)` | Not applicable, the limit is fixed | Keeps the same limit      |

- Inherited deadlines and nested policies can only shorten the budget. The earliest limit applies.
- A child operation measures `deadline('10s')` from its own start, within what its parent has left.
- An entry with no time left times out without starting anything downstream, and so does
  `deadline('0s')`. A cancellation that came first keeps its reason.
- An existing `Deadline` must use the same monotonic timeline as the operation. Otherwise the
  operation fails with a `RangeError` before any work starts. Convert a wall-clock target with
  `Deadline.at`.

Expiry looks the same as for a timeout: the caller receives a `timeout` outcome at once, and work that
ignores `signal` stays outstanding until it finishes.

## The last outcome before a timeout

When a `timeout`, a `deadline` or an inherited deadline ends a retry or poll, the timeout's error is a
`RepetitionTimeoutError` with the last outcome that the retry or poll received in time.

```ts
import {
  compose,
  deadline,
  readOnly,
  RepetitionTimeoutError,
  retry,
  timeout,
} from '@resiliencejs/core'

const pipeline = compose(deadline('30s'), retry({ maxAttempts: Infinity }), timeout('2s'))

export async function connect(open: () => Promise<string>): Promise<string> {
  try {
    return await pipeline.execute(open, { semantics: readOnly() })
  } catch (error) {
    if (!RepetitionTimeoutError.is(error)) throw error
    // The last attempt's error, which is a timeout if that attempt took too long.
    throw new Error('Gave up on the replica after 30 seconds', { cause: error.cause })
  }
}
```

- `lastOutcome` holds a value or an error, as an `Outcome<unknown>`. After an unsuccessful outcome its
  error is also the `cause`, which most loggers print. After a success there is no `cause`.
- The call that the limit interrupted does not count. If nothing had completed, the error is an
  ordinary `DeadlineExceededError`.
- `DeadlineExceededError.is` and the code `ERR_DEADLINE_EXCEEDED` recognize both errors.
- With nested policies, the outermost retry or poll that has an outcome reports it. A poll that saw
  `pending` reports that, even if a retry within it was failing when time ran out.
- `signal.reason` stays the original `DeadlineExceededError`, which operations with the same deadline
  can share. Compare errors with a guard, not with `signal.reason`.
- A parent operation does not report the last outcome of a child. Cancellation keeps its own reason.
- The message omits the outcome, but a logger that prints error properties or causes can still
  disclose it.

## Fallback

`fallback` replaces an unsuccessful outcome with a constant or the result of a provider. This one
reads a cache, then settles for a constant if the cache fails too. The compatibility suite runs
[the same example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/fallback-example.ts) on every supported host.

```ts
import { compose, fallback } from '@resiliencejs/core'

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
import { fallback } from '@resiliencejs/core'

const offlinePage = fallback('Try again soon', {
  when: (outcome) =>
    outcome.kind === 'failure' || (outcome.kind === 'success' && outcome.value === null),
})
const page = await offlinePage.execute(async ({ signal }) => {
  const response = await fetch('https://example.com', { signal })
  return response.status === 503 ? null : response.text()
})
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
import { execute, fallback } from '@resiliencejs/core'

declare function readReplica(signal: AbortSignal): Promise<string>

const replica = fallback((_outcome, context) =>
  execute(({ signal }) => readReplica(signal), { parent: context, name: 'read-replica' }),
)
```

### Events

Each event carries the usual operation and policy identifiers. Its payload is
`{ recovered }`, the kind of outcome being replaced, and never a value or error.

| Event                              | Meaning                                   |
| ---------------------------------- | ----------------------------------------- |
| `policy.custom.fallback.selected`  | The fallback chose to replace the outcome |
| `policy.custom.fallback.succeeded` | The value is available                    |
| `policy.custom.fallback.failed`    | The provider threw or rejected            |

A fallback that is interrupted after selection reports neither of the last two.

## Conditional policies

`when(predicate, { use, otherwise })` chooses between two branches, each a policy or a pipeline,
from the execution context. The compatibility suite runs
[the same example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/conditional-example.ts) on every supported host.

```ts
import { compose, fallback, timeout, when } from '@resiliencejs/core'

type Report = (signal: AbortSignal) => string | Promise<string>

// Exports get longer. Anything else is quick and can settle for an empty report.
const pipeline = when(({ operation }) => operation.name === 'export', {
  use: timeout('30s'),
  otherwise: compose(fallback(null), timeout('2s')),
})

export function readReport(name: string, report: Report): Promise<string | null> {
  return pipeline.execute(({ signal }) => report(signal), { name })
}
```

- The predicate runs once each time the policy is entered, so a retry outside it chooses again. It
  can be asynchronous. An exception from it is a policy exception, and nothing downstream runs.
- Without `otherwise`, a false predicate passes the call through unchanged.
- The selected branch runs as if it were composed in that position. It shares the operation, its
  attempt numbers and its limits, and its policies report their own events. The other branch never
  runs.
- The result type is the union of both branches. When only one branch transforms the value, the
  union includes the type that the transform accepts, since the other branch returns it unchanged.
- If either branch requires explicit semantics, so does every execution, whichever branch runs.
- Observers attached to either branch with `observe()` receive the events of the whole operation, as
  they do for any nested pipeline. One attached to both receives each event once.
- If either branch can change or supply values, a policy outside the conditional never receives a
  late success from `waitForOutstanding()`.

Each choice emits `policy.custom.conditional.selected` with the payload `{ branch }`, which is
`use`, `otherwise` or `none`. Pass an `instance` beside the branches to label the policy in events.

A custom policy can choose from any number of pipelines with `next.through(pipeline)`. It declares
`requiresSemantics` if one of them does, and `suppliesValue` if one of them supplies values. Call
`through` separately for pipelines with different result types, so that each call is checked.

## The next API

`@resiliencejs/policies/next` holds the start of
[the API that will replace everything above](https://github.com/jtmthf/resilience/issues/296). It has
`policy`, `timeout`, `retry`, `fallback`, `poll` and `custom` so far, and can change in any release. The entry point goes away once
its contents replace the old ones.

A policy is one list, outermost first. Each piece covers everything after it, and works alone too.

```ts
import { policy, timeout, TimeoutError, type WrappedFunction } from '@resiliencejs/policies/next'

// Thirty seconds for everything, ten for each time that the work runs.
const shared = policy(timeout('30s'), timeout('10s'))

interface Customer {
  readonly id: string
  readonly name: string
}

type Fetch = (path: string, signal: AbortSignal) => Promise<Customer>

/** Gives one function a shorter limit than the policy it shares. */
export function customerLoader(fetchJson: Fetch): WrappedFunction<[id: string], Customer> {
  return policy(shared, timeout('2s')).wrap(({ signal }, id: string) =>
    fetchJson(`/customers/${id}`, signal),
  )
}

export async function nameOf(load: (id: string) => Promise<Customer>, id: string): Promise<string> {
  try {
    return (await load(id)).name
  } catch (error) {
    if (TimeoutError.is(error)) return 'unknown'
    throw error
  }
}
```

- `run(work, { signal })` runs work now, and `wrap(work)` returns a function. Work receives its
  context first and its inputs after it. Annotate the types of the inputs; the rest is inferred.
- A caller who cancels gets the reason they gave. A retry can choose which error to throw, and
  a fallback can recover from errors inside it.
- `timeout` takes a duration, or a function that is asked each time a call gets there. For a deadline
  set elsewhere, use `timeout(() => deadline.remaining())`. Undefined means no limit, and with no time
  left nothing starts.
- At the limit the caller gets a `TimeoutError` even if the work ignores its signal. Its `code` is
  `ERR_DEADLINE_EXCEEDED`, and `DeadlineExceededError.is` recognizes it.

A wrapped function also has `start(...inputs)`, which returns `result`, `cancel(reason)` and
`stopped`. `stopped` resolves only when the work has really stopped. It tells how the work ended, in
the form that `Promise.allSettled` uses, which after a timeout can be a late success.

### Retry failed work

`retry()` runs the work again when it throws, up to two more times.

```ts
import { retry } from '@resiliencejs/policies/next'

export function loadReport(fetchText: (signal: AbortSignal) => Promise<string>): Promise<string> {
  return retry().run(({ signal }) => fetchText(signal))
}
```

Choose what to retry and how long to wait, and keep one call from ever running twice:

```ts
import { policy, retry, timeout, type Policy } from '@resiliencejs/policies/next'

/** The server answered, but not with a result. */
export class HttpError extends Error {
  readonly status: number
  readonly retryAfter: string | undefined

  constructor(status: number, retryAfter?: string) {
    super(`The server answered with ${status}`)
    this.status = status
    this.retryAfter = retryAfter
  }
}

// Thirty seconds for everything, ten for each of up to five calls.
const payments: Policy = policy(
  timeout('30s'),
  retry({
    retries: 4,
    shouldRetry: (error) => !(error instanceof HttpError) || error.status >= 500,
    delay: (error, attempt) =>
      error instanceof HttpError && error.retryAfter !== undefined
        ? error.retryAfter
        : `${attempt * 10}ms`,
  }),
  timeout('10s'),
)

type Send = (path: string, signal: AbortSignal) => Promise<string>

interface Payments {
  readonly find: (id: string) => Promise<string>
  readonly charge: (id: string) => Promise<string>
}

/** Both share the policy, but a second charge would take the money twice. */
export function paymentsFrom(send: Send): Payments {
  return {
    find: payments.wrap(({ signal }, id: string) => send(`/payments/${id}`, signal)),
    charge: payments.wrap(({ signal }, id: string) => send(`/payments/${id}/charge`, signal), {
      retry: false,
    }),
  }
}
```

- `retries` counts the calls after the first. `Infinity` never gives up. The caller gets the last error,
  or [one that you choose](#choose-the-error).
- `delay` takes a duration, a function of the error and of how many times the work has run, or a
  schedule from `@resiliencejs/schedule`, such as `exponential('100ms')` or
  `exponential('100ms').jittered(fullJitter())`. Each call starts the schedule anew, and gives up when
  it stops. The default is a random part of 100 ms, which doubles each time.
- `shouldRetry(error)` can answer now or later. By default every error is retried except a
  `RejectedError`, which says that a piece refused to run the work, and a
  `RepeatPreventedError`. Those are never retried.
- The next try starts after the delay even if one that timed out still runs. The first success wins,
  including a late one while a later try waits or runs, and the other tries are cancelled. With `overlap: false`, `retry` waits for
  each try to stop instead, including the last, and uses its result if it succeeds after all. A hung try then holds up the
  call until a `timeout` around the `retry` ends it, or the caller does.
- A `timeout` around a `retry` has the error of the last failed try as the `cause` of its
  `TimeoutError`, or no `cause` if none had failed.
- `{ retry: false }` on `run` or `wrap` runs the work once under any policy. A step that runs it again
  anyway gets the result of the first run, or a `RepeatPreventedError` with its error as the `cause`.
- A function that returns instead of throwing has not failed, so check the status of a `fetch` response
  and throw.

Limit each try, so that one that hangs cannot hold up the call. A try that failed may still have
changed something, so a service that receives writes, such as the bookings here, has to recognize a
repeated request:

```ts
import { policy, retry, timeout, TimeoutError } from '@resiliencejs/policies/next'
import type { DurationInput } from '@resiliencejs/time'

type Send = (path: string, signal: AbortSignal) => Promise<string>

/** Asks again if an answer takes too long, and uses whichever answer comes first. */
export function searchFrom(
  send: Send,
  patience: DurationInput,
): (words: string) => Promise<string> {
  const search = policy(timeout('5s'), retry(), timeout(patience))
  return search.wrap(({ signal }, words: string) => send(`/search/${words}`, signal))
}

/** Never asks for a seat twice at the same time. A slow confirmation still counts. */
export function bookingFrom(
  send: Send,
  patience: DurationInput,
): (seat: string) => Promise<string> {
  const booking = policy(timeout('30s'), retry({ overlap: false }), timeout(patience))
  return booking.wrap(({ signal }, seat: string) => send(`/seats/${seat}/book`, signal))
}

/** What kept failing, if the time for all tries ran out. Otherwise, the error itself. */
export function reasonFor(error: unknown): unknown {
  return TimeoutError.is(error) && 'cause' in error ? error.cause : error
}
```

### Choose the error

`throws` reduces the errors of one call to the one that the caller gets, like the callback of
`Array.reduce`. `allErrors()` collects them.

```ts
import { allErrors, retry } from '@resiliencejs/policies/next'

type Send = (path: string, signal: AbortSignal) => Promise<string>

/** No supplier could say whether the product is in stock. */
export class StockUnknownError extends Error {
  override readonly name = 'StockUnknownError'
  tries = 0
}

/** Callers see one error of the application, which says how often it was tried. */
export function stockFrom(send: Send): (product: string) => Promise<string> {
  const stock = retry({
    throws: (soFar: StockUnknownError | undefined, error) => {
      const unknown = soFar ?? new StockUnknownError('Could not check the stock')
      unknown.tries += 1
      unknown.cause = error
      return unknown
    },
  })
  return stock.wrap(({ signal }, product: string) => send(`/stock/${product}`, signal))
}

/** Tells what went wrong in each of the last two tries. */
export function importFrom(send: Send): (file: string) => Promise<string> {
  const importing = retry({ retries: 3, throws: allErrors({ keep: 2 }) })
  return importing.wrap(({ signal }, file: string) => send(`/imports/${file}`, signal))
}
```

- `throws(soFar, error)` runs after each failed try. `soFar` is what it returned for the try before, or
  undefined after the first. Annotate it if you use it; otherwise it is `unknown`.
- The last result is thrown unchanged, whatever ended the retries: no tries left, `shouldRetry`, a
  `RejectedError` or `{ retry: false }`.
- `allErrors()` makes an `AggregateError` with every error, oldest first, and the last one as its
  `cause`. `keep` limits it to the latest few. Set it with `retries: Infinity`, which would otherwise
  collect errors without end.
- `shouldRetry` and `delay` still receive the error of the try. So does a `timeout` around the `retry`,
  as the `cause` of its `TimeoutError`.
- A caller who cancels gets their own reason, and `throws` is not called for it.
- `throws` answers at once. A promise that it returns would itself be thrown. If it throws, the retry
  ends with that error.
- Pieces around the `retry` see only the error that `throws` chose. Another `retry` there would also
  repeat a refusal that is hidden inside it.

### A step of your own

`custom` adds a step that decides when to call `next`, and how often.

```ts
import { custom, type Policy } from '@resiliencejs/policies/next'

/** Counts the calls that run, including those that timed out and have yet to stop. */
export function counting(): { readonly step: Policy; readonly running: () => number } {
  let running = 0
  return {
    step: custom((next) => {
      running += 1
      const { result, stopped } = next.start()
      void stopped.then(() => {
        running -= 1
      })
      return result
    }),
    running: () => running,
  }
}
```

`next()` runs everything after the step. `next.start()` also returns `stopped` and `cancel`, like
`start` of a wrapped function. The second argument holds:

- `signal`, which aborts when the step should stop.
- `operation`, the same object for every try of one call. Use it as a `WeakMap` key.
- `takeRetry()`, which says whether the step may run `next` again. Call it before each extra run.
  It uses up one of the `retries` of the `retry` around the step, so that all extra runs together
  never exceed them. Without a `retry` around the step, there is no limit and it returns true.
  Once the step has ended, it returns false.
- `preventRetry()`, which keeps the work from running again for this call. `takeRetry` then returns
  false.

```ts
import { custom, type Policy } from '@resiliencejs/policies/next'

/** Tries the next address at once after a failure, before the retry outside waits. */
export function nextAddress(): Policy {
  return custom(async (next, { takeRetry }) => {
    try {
      return await next()
    } catch (error) {
      if (!takeRetry()) throw error
      return next()
    }
  })
}
```

A policy that a step runs itself, as in `custom((next) => other.run(next))`, starts a call of its own.
It shares neither the limit nor `preventRetry()` with the list, so prefer to put `other` in the list. To
retry only some calls, let a step before the `retry` call `preventRetry()` for the rest.

After a timeout, `retry` uses a late success even through a step that passed the timeout on. The code
of the step after `await next()` does not see that result, so check results inside the work. A step that
throws an error of its own keeps the late success to itself.

A context creates its members when they are read, so spreading it, as in `{ ...context }`, leaves
them out. Pass `signal` itself. Once a step has returned its result, `next` refuses with a `StepEndedError`.

### Return another result when a call fails

Put `fallback` before the pieces whose errors it should handle. Its value becomes part of the
result type. See the [fallback reference and customer lookup example](https://github.com/jtmthf/resilience/blob/main/apps/docs/content/reference/fallback.mdx).

When moving from the current API to the ordered list, use `fallback(() => value)` in place of
`fallbackValue(value)`. For a conditional fallback, check the error in the callback and throw it
again if you want it to pass through. The ordered API treats thrown errors and rejected promises
as failures.

### Wait for a job to finish

Use `poll` from `@resiliencejs/policies/next` to check a job immediately and return the first
result that `until` accepts. See the [poll reference and job example](https://github.com/jtmthf/resilience/blob/main/apps/docs/content/reference/poll.mdx).

When upgrading from the policy API:

- The old poll defaults to 30 checks spaced one second apart. The new poll requires
  `every`. A fixed interval or delay function has no check limit, so use an enclosing
  `timeout` when you need a total time limit. For an exact count, use `every: fixed('1s').limit(29)`
  from `@resiliencejs/schedule` for up to 30 checks. If the schedule stops before
  `until` accepts a result, the poll throws `PollingExhaustedError` with the last result.
- Pass an existing `schedule` as `every`. Every poll starts a fresh schedule driver.
- Replace `repeat` with `collect` or `reduce` with a loop for a fixed number of calls,
  or keep an array or running total inside the check when polling for a condition.
  Keep the accumulator local to each invocation and update it after each successful check.
