# Phase 2 — Time and cancellation

**Design accepted for implementation planning.** The first step is to establish the [runtime and TypeScript support matrix](#compatibility).

Every time-dependent behavior must be testable with controlled time and reproducible randomness. This design covers tasks 7–18. The [verification plan](#verification) defines how to demonstrate that property.

## Package boundaries

Use three independently versioned packages. Expose test implementations through dedicated `/testing` entry points. Use immutable values, structural capability interfaces and factories for behavior. Provide production defaults and allow individual dependencies to be injected without changing global state.

| Entry point        | Tasks     | Public capabilities                                                  |
| ------------------ | --------- | -------------------------------------------------------------------- |
| `time`             | 7, 8, 12  | Duration, instants, clock contracts and deadlines                    |
| `time/system`      | 8, 10     | System clock, cancellable timers and asynchronous sleeping           |
| `time/testing`     | 9, 10     | Virtual clock and controlled timers and sleeps                       |
| `cancellation`     | 13, 14    | Native signal integration, cancellation reasons and scope lifecycles |
| `schedule`         | 11, 15–18 | Random source, schedules, backoff, jitter and combinators            |
| `schedule/testing` | 11        | Seeded and scripted random sources                                   |

Both `cancellation` and `schedule` depend on `time`. Neither depends on the other. The time package accepts native signals directly.

## Compatibility

Before finalizing production declarations, establish minimum actively supported versions for Node.js, Bun, Deno, browsers, edge runtimes and TypeScript. Test the [portable core requirements](adr/0002-portable-core.md) for Temporal and explicit resource management independently. Require each feature from the first release if it passes all four checks. Phase 1's ES2022 tooling target does not determine the release baseline.

Keep `fromTemporal()` and `toTemporal()` on Duration and wall-clock Instant. While Temporal is optional, use conditional types so consumers without Temporal declarations can import the values and perform ordinary arithmetic. Check runtime availability on conversion. No separate Temporal import is required.

Keep `dispose()` available on scopes. While explicit resource management is optional, expose the disposal hook where supported and keep core imports usable without it. Test the hook and consumption through `using` separately.

## Time

- Require [explicit durations](adr/0003-exact-elapsed-durations.md). Accept units from nanoseconds through fixed weeks. Accept fractional numbers that resolve to whole nanoseconds, reject unsafe integer numbers and support bigint quantities.
- Parse compact sums such as `1h 30m` and ISO 8601 elapsed durations. Consume the entire input. Use one lossless ISO representation for strings and JSON, including `PT0S` for zero.
- Follow Temporal conventions for immutable arithmetic, equality, comparison and rejection of implicit numeric coercion. Underflow throws unless the caller explicitly requests saturating subtraction. Lossy unit conversions require a rounding choice.
- Multiply by finite non-negative scalars and divide by finite positive scalars. Require explicit rounding for fractional nanoseconds. Support floor, ceiling, truncation and nearest with ties to even.
- Reject out-of-range Temporal conversions and nonzero calendar fields in incoming durations, including days and weeks. Callers resolve these first. Serialize a fixed day as `PT24H`.
- Keep clock readings, cancellable callbacks and asynchronous sleeping separate. Round timer delays up to host precision. Even a zero sleep completes asynchronously.
- Distinguish wall-clock and monotonic instants in types. Reject comparisons and differences across monotonic timelines at runtime.
- [Anchor deadlines once](adr/0005-anchor-deadlines-to-monotonic-time.md). Support unlimited deadlines, constrain children to the earliest applicable limit and clamp expired budgets to zero. Deadline values own no timers.
- `Deadline.never` represents an unlimited budget. Its `remaining()` returns `undefined` and `isUnlimited` is true. Every finite deadline returns a `Duration`, including zero at expiry.
- Advance virtual clocks manually, moving both timelines together. Allow separate wall-clock corrections. Run due work chronologically, breaking ties by registration order. Include newly scheduled work due within the advance. Provide synchronous and asynchronous advancement with a configurable execution limit and diagnostics.

## Timers and virtual time

- `TimeSource` combines Clock, Timer and Sleeper on one timeline. System and virtual time provide all three. Accept narrower capabilities where possible. Reject mismatched timelines synchronously before acquiring resources.
- Default virtual wall time to the Unix epoch and monotonic time to zero with an empty queue. Allow explicit initial readings. At equal timestamps, newly scheduled work joins the end of the queue and counts toward the execution limit.
- Recheck the monotonic target before firing. Split long waits into bounded host timers. A one-shot handle releases callback references on cancellation, tolerates repeated cancellation and does nothing after execution.
- Zero sleep yields to a timer turn. Sleep settles once, releasing its listener on completion or cancelling its timer on abort.
- Support advancing by a duration, to a target and to the next timer, running all timers and inspecting pending counts. Reject recursive or concurrent advancement. A thrown callback stops advancement at its scheduled instant with the original error and remaining queue intact.
- Asynchronous advancement gives promise continuations opportunities to run. Its guarantees cover the owned timer queue. Tests coordinate external asynchronous work explicitly.

## Cancellation

- At construction, check an already-cancelled parent first, then an aborted external signal, then an expired deadline. After construction the first observed cancellation wins.
- Reuse parent enforcement for unchanged inherited deadlines. Allocate a child timer only for an earlier deadline. Expiry follows monotonic time even if the host has yet to deliver the timer callback. Policies must check the deadline when deciding whether to start work.
- Release owned timers and subscriptions on completion, cancellation, expiry, disposal, exceptions, rejection and losing a race. Cleanup must not depend on garbage collection.
- Callers compose signals with `AbortSignal.any()` directly. If several inputs are already aborted, iterable order determines the reason. Expose no public wrapper. Scopes and sleeps [own their subscriptions](adr/0007-own-scope-subscriptions.md) and release them on completion.
- Accept and expose native `AbortSignal`. Cancellation is cooperative and irreversible. Preserve the first reason, including falsy values and object identity. Check pre-aborted inputs before allocating timers, subscribing or calling user code.
- Give library-generated `CancellationError`, `DeadlineExceededError` and `ScopeDisposedError` stable codes. Use `CancellationError` for reasonless explicit scope cancellation. Preserve native default reasons on incoming signals.
- A scope owns its controller, external and parent subscriptions, deadline enforcement and attached children. Cancellation flows down only and releases cancellation resources. An expired deadline cancels the scope immediately without a timer, after checking pre-aborted inputs.
- Cancellation and disposal are idempotent. Disposal cancels active scopes, preserves prior reasons, recursively disposes attached children and ends further use. The `Symbol.dispose` hook delegates to `dispose()`.
- `withCancellationScope` disposes on callback settlement, preserving the callback result or failure. Scope disposal does not join tasks. Independent background work requires a separate root.

## Scheduling

### Traversal and randomness

Each call to `schedule.driver()` creates an [independent traversal](adr/0004-separate-scheduling-from-execution.md). Evaluate generic input synchronously without external I/O. A fixed delay starts at evaluation, so work between evaluations affects the cadence. Consumers decide what an occurrence means.

- `next` returns stop or continue with a duration. Count continuations, excluding the initial operation. Stop is terminal. Later calls perform no evaluation or random draws.
- If a custom step, predicate or transformation throws, propagate the original error and prevent further use of that driver. A fresh traversal remains available.
- Capture one monotonic instant per evaluation across the whole composition. Expose input, prior continuation count, elapsed time since traversal began and the previous emitted delay if present.
- Provide `createSchedule` with a per-traversal state initializer and a step function. Built-ins use the same abstraction where practical.
- Inject randomness at driver creation or supply a factory for fresh sources. A reusable definition must not share mutable random state across traversals.
- A synchronous random source supplies uniform samples in `[0, 1)`. Use SplitMix64 for reproducible tests and publish [stable reference sequences](../packages/schedule/README.md#reference-sequences) across runtimes and versions. A scripted test source throws on exhaustion by default.

### Backoff

For a positive initial delay of 100 ms, a linear increment of 100 ms and the default exponential factor of 2, uncapped recurrences begin as follows.

| Strategy    | First six delays in milliseconds |
| ----------- | -------------------------------- |
| Fixed       | 100, 100, 100, 100, 100, 100     |
| Linear      | 100, 200, 300, 400, 500, 600     |
| Exponential | 100, 200, 400, 800, 1600, 3200   |
| Fibonacci   | 100, 100, 200, 300, 500, 800     |

Fixed delays may be zero. Offer `immediate()` for this case. Growing strategies require a positive initial delay. Exponential factors must be finite and greater than one, including fractional factors. An optional maximum must be at least the initial delay. Saturate there and stop growing intermediate values.

For exponential backoff, round each mathematical term up to whole nanoseconds independently. With a 1 ns initial delay and factor 1.5 the first five delays are 1, 2, 3, 4 and 6 ns.

### Jitter

For a delay `d`, uniform sample `u` in `[0, 1)` and proportion `p` in `[0, 1]`, apply these transformations using integer nanoseconds. Floor the sampled result without converting the entire duration to a floating-point number.

| Strategy     | Sampled delay                                |
| ------------ | -------------------------------------------- |
| Full         | `u × d`                                      |
| Equal        | `(1 + u) × d / 2`                            |
| Proportional | `d × (1 − p + 2pu)`                          |
| Decorrelated | `min(max, base + u × (3 × previous − base))` |

Use one stateful decorrelated algorithm. Initialize the previous delay to the base, require an explicit maximum, cap after sampling and retain the emitted result. With a 100 ms base, 400 ms maximum and repeated samples of 0.5, the first four delays are 200, 350, 400 and 400 ms.

Clamp the floored sample to the representable bounds, rounding the lower bound up and the upper bound down. Equal jitter on 3 ns therefore emits at least 2 ns.

### Combinators

Fluent combinators return new immutable definitions. Each wraps the preceding schedule. Transformations apply in written order. A 10-second cap followed by 20% proportional jitter can exceed 10 seconds. A final cap enforces the bound.

| Combinator                   | Contract                                                                                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limit(n)`                   | Permit at most n continuations. Zero stops without evaluating the inner schedule.                                                                         |
| Elapsed limit                | Stop if elapsed time plus the proposed delay reaches or exceeds the budget. Never shorten the delay to fit. The consumer enforces the execution deadline. |
| `intersect`                  | Stop if either side stops. Otherwise emit the longer delay.                                                                                               |
| `delay` and `mapDelay`       | Add a fixed duration or transform the delay. Preserve stop.                                                                                               |
| `jittered` and `cap`         | Apply jitter or bound the emitted delay.                                                                                                                  |
| `while` and `until`          | Check input and context before advancing the inner schedule. Stop on a failed while condition or a satisfied until condition.                             |
| `resetWhen` and `resetAfter` | Reset inner traversal state on a matching input or after inactivity. Preserve the enclosing traversal.                                                    |

Evaluate intersections left to right and skip the right side when the left stops. Reset only the wrapped traversal, before evaluating the triggering input. Inactivity is the monotonic gap between evaluations, including an exact threshold match. Preserve the random stream position and outer state. A stopped driver stays stopped.

## Verification

Exercise arithmetic, nesting, backoff and jitter properties. Test cancellation races, resource cleanup and independent traversals under concurrency. Keep real clock and timer checks separate from deterministic tests. Verify equivalent behavior across supported hosts and check packed declarations with `skipLibCheck: false`, including an ES-only consumer for host-independent imports.

In isolation, fail deterministic tests on unexpected access to host clocks, timers or randomness. Build a test-only consumer combining virtual time, seeded jitter, limited exponential backoff, cancellable sleeps and nested scopes with a finite deadline. Replay identical inputs and seeds to compare decisions, timestamps and reasons. Cover success, parent cancellation, expiry during sleep, wall-clock corrections, concurrent traversals, cleanup and runaway timer diagnostics.
