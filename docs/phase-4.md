# Phase 4 · First resilience policies

Tasks 30–37 complete the first internally releasable execution SDK. Verify the policies together with deterministic tests and the portable compatibility suite. Adoption by a particular application is outside this milestone.

## Public API

Use [`@resiliencejs/core` for portable execution](adr/0015-bound-core-to-portable-execution.md) with a single import in introductory examples. Keep individual packages independently usable, with the seven built-in policies in `@resiliencejs/policies`. Each built-in policy supports direct execution and composition with `compose()`.

Public duration inputs accept a `Duration` or a string parsed at construction. Reject invalid configuration immediately. Provide `readOnly()`, `idempotent()`, `keyedIdempotent(key)` and `nonIdempotent()` alongside the existing operation semantics objects.

Use `operation()` to bind reusable work to its operation semantics once. Reject conflicting semantics at execution while accepting other execution options. Each execution starts a distinct logical operation. Continue to accept ordinary functions.

Built-in policies are immutable and accept an optional `instance` identifier. Preserve concise calls such as `timeout("2s")` alongside `timeout("2s", { instance: "request-timeout" })`. Test concurrent reuse of each policy. Keep counters, drivers, accumulators and collected errors local to each invocation.

Follow the existing `ResilienceError` conventions for library errors, including stable codes and recognition across compatible package copies. Preserve native `AggregateError` and custom exhaustion errors.

Retry, repeat and polling [require explicit operation semantics](adr/0014-require-semantics-for-repetition-policies.md). Supply them through `operation()` or in execution options for ordinary functions. Carry the requirement through nested composition, result transformations and observer attachment for `execute()`, `executeOutcome()` and `start()`. Pipelines without these policies retain optional semantics.

## Policy behavior

Reject invalid static configuration synchronously at construction, including invalid counts, incompatible options and unbounded collection. Express invalid combinations in the types wherever possible. Retain runtime validation for dynamic configuration and JavaScript callers.

Measure [relative deadlines from operation start and timeouts from policy entry](adr/0012-anchor-relative-deadlines-to-operation-start.md). The kernel enforces the earlier of the inherited and requested limits. A zero duration expires immediately with no downstream physical attempt. Preserve cancellation if it already won.

Default retry to three attempts including the initial one, with exponential backoff starting at 100 ms, doubling each time and using full jitter. [Consider unknown application failures and attempt timeouts](adr/0013-retry-unknown-application-failures.md). Stop on caller cancellation, policy errors and ordinary rejections by default. Report scheduled, suppressed and exhausted retries through typed lifecycle events.

Policy callbacks, including predicates, reducers, exhaustion handlers and fallback providers, accept synchronous and asynchronous results. Process ordinary values immediately without an extra microtask. Await promises and thenables before advancing. Reuse the kernel's approach to inspecting results. Honor cancellation and deadlines during evaluation. Unexpected predicate and reducer exceptions are policy failures. Test callback ordering for synchronous results, promises and foreign thenables.

## Retry

Count calls to the continuation within each retry policy invocation. The initial call counts toward `maxAttempts`. Two nested limits of three can produce nine physical attempts. Support explicit unlimited retries with `maxAttempts: Infinity`.

Use a fresh schedule driver for each invocation. A supplied backoff schedule replaces the default, including its jitter. Stop when either the schedule or the attempt limit runs out. If a delay exceeds the remaining budget, let the deadline interrupt the wait. Never shorten a delay to fit another attempt.

Pass the classified downstream outcome and execution context to an optional `when` predicate. It replaces the default retryability decision and can select successful values. Cancellation of the retry scope always stops the loop, interrupts waits and preserves the original reason.

If repetition is unsafe, preserve the downstream outcome and emit a suppression event with the reason. For unsafe overlap, stop immediately by default or opt into `onOutstanding: "wait"` subject to cancellation and the inherited deadline. The kernel can still refuse an invocation if eligibility changes after the policy checks it.

While waiting, accept an available late success that satisfies classification and can safely pass through the continuation. Cancellation and enclosing deadlines retain precedence.

### Exhaustion

When another retry would otherwise proceed but the local attempt limit or schedule is exhausted, return the final downstream outcome by default. Preserve error identity. Allow an exhaustion strategy to produce a domain-specific error or collect errors with `exhaustion: aggregateErrors()`. Collect history only on request.

Each strategy sees only the continuation outcomes observed by its own retry invocation, in call order. Nested strategies can produce nested aggregates. Skip exhaustion handling on ordinary completion, permanent failure, suppression, cancellation and enclosing deadline expiry.

Custom exhaustion handlers receive the final classified outcome, local invocation count and execution context. Convert the returned `Error` into a failure outcome. A successful value selected for retry can also reach exhaustion. A handler can turn it into a domain error. Aggregation collects only actual errors and preserves a final successful value if there are none.

## Repeat and polling

Repeat requires at least one of `times`, `while`, `until` or an explicit schedule. The two predicates are mutually exclusive. `times` includes the initial call. Default to immediate scheduling. Propagate the first unsuccessful outcome.

Infer the result from one of three mutually exclusive modes. By default return the final successful result, including when the limit stops repetition. With `collect: true`, require a finite count and return all successful values in execution order. With `collect: { limit: n }`, retain the latest n in order, even during unlimited repetition. With `reduce`, initialize an independent accumulator per invocation and update it incrementally with each success.

Poll requires `until`. Observe immediately, then wait one second by default after each completed observation. Default to 30 calls including the first, without jitter. If the condition remains unmet at the attempt or schedule limit, report `PollingExhaustedError`. Propagate unsuccessful outcomes. Compose retry inside polling to handle transient failures independently for each observation.

Both accept either `interval` for a fixed delay or `schedule` for a custom schedule. Measure delays from completion of the previous observation.

Include the terminating success in collection and reduction. On failure discard partial results and propagate the original failure. If repeat or polling requires another invocation but repetition is unsafe, reject with `UnsafeRepetitionError` so the caller can distinguish incomplete work from success.

Give `PollingExhaustedError` a stable code, the last observed value, local observation count and elapsed duration. Omit the value from the error message.

## Fallback

Accept a constant value or a synchronous or asynchronous provider receiving the downstream outcome and context. Support an explicit way to supply a function as a value. Widen the result type to include the synthetic fallback result. Propagate the provider's own failure with its original error identity.

By default recover application failures, downstream timeouts and ordinary policy rejections. Pass through successes, unsafe repetition rejections, unexpected policy exceptions and cancellation. A custom `when` predicate can inspect classified outcomes including successful responses. Enclosing cancellation and deadlines always take precedence.

Only enclosing policies govern the provider. For example, a fallback outside retry and timeout but inside a deadline uses the remaining deadline budget. Providers can explicitly start child operations. Leave automatic failover to a later phase.

## Conditional policies

`when(predicate, { use, otherwise?, instance? })` evaluates the context predicate once per invocation. Either branch can be a policy or pipeline. A false predicate without an alternative passes through unchanged. Combine the requirements of both branches, including explicit semantics, and infer the union of possible result types.

Run the selected branch as if statically composed within the same logical operation. Preserve attempt numbering, context, individual policy identities, scopes and events. Only the selected branch produces invocation events. Observers of either branch receive the events of the whole operation, as they do for any nested pipeline.

## Kernel integration and observation

Support invoking a selected pipeline through the continuation. Distinguish application failures, intentional policy failures and unexpected policy exceptions within the existing failure kind. Default fallback can recover a deliberately supplied domain error and must propagate an unexpected policy exception.

Use typed, namespaced lifecycle events with kernel correlation. Include local counts, delays and suppression reasons where relevant. Omit application values and errors by default.

| Policy               | Events                            |
| -------------------- | --------------------------------- |
| Retry                | Scheduled, suppressed, exhausted  |
| Repeat               | Scheduled, completed              |
| Poll                 | Scheduled, satisfied, exhausted   |
| Fallback             | Selected, succeeded, failed       |
| Conditional          | Branch selected                   |
| Timeout and deadline | Existing scope and outcome events |

## Long-running execution

Retry, repeat and polling accept an explicit `Infinity` limit without requiring a deadline or cancellation signal. Independent schedule limits and scope interruptions still apply. Periodically yield to the host through the injected runtime during sustained immediate repetition so timers and cancellation can run. Demonstrate cancellation in examples.

Before shipping unlimited repetition, bound retention of delivered attempt history and track eligibility incrementally. Preserve unresolved evidence about earlier effects, outstanding work and the ability to receive abandoned results. Test sustained execution for stable resource use with delivered results, and separately exercise late settlement and interrupted waits.

## Developer guide

Verify examples against built package exports. Start with one package and cover operation semantics, timeout and deadline placement, retry classification and exhaustion, repeat versus polling, fallback, conditional policies, cancellation and outstanding work. Show custom policies and lifecycle observation. Demonstrate retry amplification and how HTTP error responses can fulfill a Fetch promise.

## Implementation sequence

Follow the native dependencies on the child issues of [Phase 4 spec #94](https://github.com/jtmthf/resilience/issues/94). Build [finite retry #104](https://github.com/jtmthf/resilience/issues/104) in parallel with the time policies. Verify them together in [the first end-to-end example #100](https://github.com/jtmthf/resilience/issues/100). Complete [the composition matrix #115](https://github.com/jtmthf/resilience/issues/115) before [the guide and release rehearsal #111](https://github.com/jtmthf/resilience/issues/111).

Use the [roadmap](roadmap.md) task numbers. Ship examples, public exports, portable tests, type tests and compatibility coverage with each policy. Start the [composition tests](#composition-tests) as soon as the relevant policies exist. Implement retry first, extract shared repetition behavior when building repeat and verify it through polling.

| Step | Roadmap tasks | Deliverable and verification                                                                                                                                                                                                                               |
| ---- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | 30            | Introduce `@resiliencejs/policies` and `@resiliencejs/core` with an executable timeout. Verify direct and composed calls through built exports, zero duration and cancellation of uncooperative work. Register both packages in the compatibility fixture. |
| 2    | 31            | Expose operation start time to policies as needed. Add relative and existing deadlines. Re-enter both time policies under virtual time and prove only the timeout renews.                                                                                  |
| 3    | 32            | Add `operation()`, semantics helpers and requirement propagation. Verify nested, observed, transformed and dynamic pipelines before enabling retries. Accept duration strings in schedule constructors.                                                    |
| 4    | 32, 37        | Deliver finite retry with classification, safety, interruptible backoff and decision events. Run the introductory deadline, retry and timeout example through `@resiliencejs/core`. Test both nesting orders, interruption and unsafe repetition.          |
| 5    | 32–34         | Finish outstanding-work handling and exhaustion strategies. Enable unlimited repetition after the kernel passes the long-running execution tests.                                                                                                          |
| 6    | 33, 34        | Reuse scheduling and interruption behavior for repeat, then polling. Verify collection, reduction, polling exhaustion and retry inside polling.                                                                                                            |
| 7    | 35, 36        | Verify fallback after retry exhaustion and conditional selection across typed pipelines. These policies can progress independently once their kernel support is available.                                                                                 |
| 8    | 37            | Complete the interaction matrix, verify concurrent reuse and compile and run the developer guide against built exports. Run workspace and compatibility checks and rehearse the internal release.                                                          |

Start kernel work alongside the first two policies. Incremental eligibility and bounded history gate unlimited execution. Failure provenance supports exhaustion and fallback. Branch invocation within the same operation supports conditional policies. Verify each kernel change independently before its consumers rely on it.

## Composition tests

Check that types reject missing semantics on composed repetition policies and accept both ways to supply them. Exercise a dynamically assembled pipeline with missing semantics and verify that it reports how to fix the configuration with zero physical attempts.

Use virtual time and a recording observer to check the caller's outcome, attempt count and outstanding work separately.

| Interaction                      | Expected behavior                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Timeout around retry             | One timeout covers all calls and backoff. Expiry prevents another attempt.                                   |
| Retry around timeout             | Each invocation gets a fresh timeout within the inherited deadline.                                          |
| Deadline during backoff          | The wait ends at the deadline with a timeout. No further attempt starts.                                     |
| Cancellation during execution    | The caller receives the original reason. Track uncooperative work until it finishes.                         |
| Cancellation during backoff      | Interrupt the wait, preserve the reason and start no further attempt.                                        |
| Fallback after retry exhaustion  | Invoke the provider once with the final downstream outcome.                                                  |
| Permanent and transient failures | With safe work and default retry behavior, stop on a non-retryable classification and retry a retryable one. |
| Unsafe non-idempotent retry      | Suppress repetition when effects remain uncertain or an earlier attempt is outstanding.                      |

## Milestone 1 internal release rehearsal

On 2026-12-27, the [developer guide](developer-guide.md) and private workspace builds passed
the local rehearsal for [#111](https://github.com/jtmthf/resilience/issues/111) on top of
`3f732d0`. Core, cancellation, execution, policies, schedule and time remained private at
0.1.0. All declared JavaScript and declaration entry points were present after building.

| Workspace command                      | Result                                                                                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm format` followed by `pnpm check` | Passed builds, publint, formatting, lint, type and declaration checks, tests and knip.                                                                                               |
| `pnpm check:compat`                    | Passed 2,529 tests across Node.js 26.15.1, Playwright Chromium (build 1260) and local Cloudflare Workers, plus 823 each on Bun 1.5.0 and Deno 2.9.9. All five ran the 19 core tests. |

Use the [compatibility setup](../CONTRIBUTING.md#packaging-and-compatibility) to reproduce the run.
Chromium needed permission to launch outside the local sandbox. The examples use controlled
dependencies and virtual time for timing assertions. This verifies built workspace exports
and declarations. It leaves registry installation, production workloads and downstream
integration unverified. No packages were published or versions changed, and no downstream
applications were modified.
