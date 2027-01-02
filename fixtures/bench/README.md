# Benchmarks

Compares the overhead that `@resiliencejs/core` adds to each operation with that of other popular
libraries. Run it on an otherwise idle machine. It takes about a minute.

```sh
pnpm bench                  # every scenario
pnpm bench retry timeout    # only these
```

The [scenarios](src/scenarios.ts) configure each library to do the same job, then check its result
and how often it called the work before measuring. Each case runs in its own process, in a different
order each round. Time is the median of three rounds, beside the fastest and slowest. Allocation is
an estimate from a separate run with a larger young generation.

## Reading the results

- The work finishes immediately, so these numbers show overhead alone. Compare them with the duration
  of a real call: 50 µs is 0.1% of a 50 ms request.
- The libraries do not offer the same guarantees. Only Resilience tracks attempts, classifies outcomes
  and checks repetition safety. `p-timeout` and `opossum` give the work no abort signal here, and
  `opossum` always includes a circuit breaker.
- `hand-written` is the least code that does the job, as a lower bound.
- `async-mutex` and `async-sema` appear where they can do the same job. `async-sema` has no weights.
  Neither can interrupt one waiting caller, and `async-mutex` can set its free units but tracks no
  capacity, so `semaphore-resize` and `semaphore-cancellation` compare with hand-written code only.
- `task-group`, `task-group-sync`, `task-group-fan-out-*`, `task-group-nested`, `task-group-churn` and
  `task-group-cancel` compare with native composition, which guarantees less.
  `Promise.all` rejects on the first failure while its siblings still run, and cannot stop them.
  `Promise.allSettled` waits for every child, but reports failures only as results to inspect. Both
  take a list fixed in advance and offer no way to cancel or to stop waiting. A group accepts children
  until it closes, cancels siblings when one fails, combines independent failures, lets each join be
  interrupted and forgets successful children while others run. Every version discards the
  results here. In `task-group-churn`, `Promise.all` also pays to keep every promise until the end, and
  the `hand-written` loop owns only the child it awaits. `task-group-cancel` shares an `AbortController`
  and leaves out `Promise.all`, which would not wait for the cancelled children.
- The `keyed-*` and `flight-*` scenarios compare with hand-written maps, which guarantee less.
  - The hand-written locks serve each key in arrival order and forget it once it is free. They cannot
    close, let a waiting caller leave or issue a permit. The rows marked `kept` never forget a key, so
    `keyed-unique` leaves them out: their memory would grow with every call.
  - The hand-written flights and `p-memoize`, with `cache: false`, share outstanding work and forget it
    once it ends. They return one promise to every caller, so nobody can leave and the work is never
    asked to stop. Later callers still join work that every earlier one gave up on. `Singleflight`
    gives each caller its own promise. Once everyone has left, it aborts the signal of the work and
    starts none for that key until the work ends. `flight-abandoned` and `flight-closed` use other
    hand-written code that waits for earlier work or closes, and leave out `p-memoize`, which can do
    neither.
  - All of them compare keys as a `Map` does. `p-memoize` does so for the first argument by default, so
    `flight-unique` passes it the same new object as the others.
- `queue-buffered` and `queue-handoff` compare with a hand-written pair of lists, whose consumers cannot leave.
  `queue-iterate` compares with a minimal async iterator over an array, and `queue-full` with lists whose producers
  cannot leave either. `queue-rendezvous`, `queue-overflow`, `queue-ordered`, `queue-fair`, `queue-expiring`, `queue-composed`, `queue-max-wait`, `queue-ready`, `queue-scheduled`, `drain-register`, `drain-cycle`, `shutdown` and `gate-refused` measure Resilience alone.
- `gate-free` and `gate-contended` compare with `Semaphore`, which has no limit on waiting and refuses nobody with a reason.
- `recovery` runs 1,000 operations at once, because one alone would mostly measure its 1 ms timers.
  Its time per operation is throughput, not latency.
- The rows marked `list` use `@resiliencejs/policies/next`, which will replace the kernel behind the other
  `resilience` rows. They leave out lifecycle events, classification and repetition safety.
- `direct`, `timeout-unread`, `timeout-nested`, `retry-timeout` and `custom-step` compare only those two.
- `retry-late` measures the list alone, because the others ignore a success that comes after a timeout.
- `retry-fails` measures the list alone, to show what collecting every error adds to throwing the last.
- `start`, `external-signal`, `nested`, `observed` and `composed-per-call` measure Resilience alone, to
  compare revisions. The first four need an operation
  [from the start](../../docs/adr/0020-create-an-operation-when-something-needs-it.md), which the
  other execution scenarios avoid.
- Results from different machines or Node.js versions are not comparable.

## Comparing allocation

```sh
pnpm bench --allocation queue-handoff queue-full
```

This measures only allocation, three times for each row. Most rows take a few seconds, and those with 1,000 callers
up to a minute. It doesn't need an idle machine: most scenarios stay within 2% while other work runs. Those with
timers, such as `timeout`, can vary by half, so compare their lowest values and repeat them. Run it on the base
revision and on the change, but not beside tests in the same checkout, because it rebuilds the packages they import.

## Comparing revisions

The [Phase 4 baseline](baseline.md) records `retry`, `timeout`, `fallback`, `pipeline` and `recovery`, and
[later results](baseline.md#cheaper-operations) for every execution scenario. The
[synchronization baseline](sync-baseline.md) records the `deferred` comparison with native
`Promise.withResolvers()`, the `signal-*`, `latch*` and `barrier*` comparisons with hand-written code, and the
semaphore, mutex, read-write lock and keyed mutex comparisons with hand-written code, `async-mutex` and `async-sema`, the `task-group` comparison with native promise composition, the `task-group-failure` comparison with hand-written code, and the `flight-*` comparisons with hand-written code and `p-memoize`. Its
[exit measurements](sync-baseline.md#phase-5-exit-measurements) cover the remaining scenarios and compare every established
path with the revision that introduced it. Use them to identify the work and guarantees to preserve. For a
decision about a change, measure both revisions locally.

1. Use clean checkouts of the base and candidate on the same idle machine, with the same Node
   version, runtime flags and power settings. Install each locked dependency tree with
   `pnpm install --frozen-lockfile`. Keep the scenario, correctness checks and harness settings
   identical. Finish other builds and tests before measuring.
2. Run `pnpm bench` on each revision in turn. Save both reports, including the revision and host.
   Record any difference in guarantees. Compare the Resilience rows for the same scenario.
3. Investigate when any of these thresholds is met, including equality.

| Metric                            | Candidate relative to base                 | Trigger |
| --------------------------------- | ------------------------------------------ | ------- |
| Execution or established hot path | candidate median µs/op ÷ base median µs/op | ≥ 1.05  |
| Contended throughput              | base median µs/op ÷ candidate median µs/op | ≤ 0.90  |
| Allocation                        | candidate KB/op ÷ base KB/op               | ≥ 1.10  |

Apply the time check to every execution scenario and also check throughput for recovery. At fixed
concurrency, throughput in operations per second is 1,000,000 divided by µs/op.

Repeat a flagged pair twice on the same idle machine and Node version, reversing which revision
runs first each time. Use the median of the three paired ratios for each metric. If results vary
widely, investigate load and repeat before drawing conclusions. Include the reports in the PR.
Fix a confirmed regression before merging or document its cause, the measured cost, the guarantee
or benefit that warrants it and the alternatives considered. Require reviewer agreement before
accepting that cost. Preserve the old report in Git when updating the baseline and link the decision.

Shared CI runs no wall-clock comparisons. The [portable composition test](../../packages/policies/tests/composition.portable.test.ts)
in `pnpm check` counts timer registrations for 1, 3 and 64 attempts. It fails above one timeout per
attempt plus one sleep per retry, or if timers or outstanding work remain at quiescence. This bounds
observable timer work. It cannot detect extra CPU work or arbitrary heap retention.

The test uses `start()` with a virtual clock to observe quiescence. Supplying a clock disables
[deferred execution](../../docs/adr/0020-create-an-operation-when-something-needs-it.md).
Timer changes exclusive to the default `execute()` paths are outside this guard.
