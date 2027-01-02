# Concurrency stress

`pnpm check:stress` runs the extended concurrency workloads from the [Phase 5 stress gate](../../docs/phase-5.md#model-and-stress-gates) and the queue workloads of [Phase 6](../../docs/phase-6.md#verification). It checks progress, exact outcomes, conservation, cleanup and bounded retention after quiescence at sizes too large for normal CI. Wall-clock performance stays in [`pnpm bench`](../bench/README.md); bounded protocol exploration stays in [`pnpm check:models`](../../models/README.md).

```sh
pnpm check:stress                         # every workload, default seeds
pnpm check:stress signal-waiters          # select by name
pnpm check:stress cancellation-storm --seed 161
```

Run it after changing synchronization primitives, queues or the cancellation and wait machinery. It needs Node.js with `--expose-gc`, which the fixture's `stress` script supplies.

## Workloads

| Workload                |   Minimum | Default seed | What it checks                                                                                             |
| ----------------------- | --------: | -----------: | ---------------------------------------------------------------------------------------------------------- |
| `signal-waiters`        |   100,000 |          `0` | 100,000 simultaneous waits, arrival-order wakeup, reset and reclamation                                    |
| `cancellation-storm`    |   100,000 |        `161` | 100,000 interruptions through signals and scopes in seeded order, reclamation                              |
| `semaphore-cycles`      | 1,000,000 |          `0` | Sequential weighted acquisitions, exact counts after each step, reclamation                                |
| `semaphore-transitions` | 1,000,000 |        `165` | Random acquires, releases and resizes with interruptions, compared with a model after each step            |
| `semaphore-waiters`     |   100,000 |        `165` | 100,000 simultaneous weighted waiters, arrival order, capacity and reclamation                             |
| `semaphore-storm`       |   100,000 |        `165` | 100,000 interruptions in seeded order around waiters that must still be served in arrival order            |
| `mutex-contention`      |   100,000 |        `170` | Sustained updates to one account, arrival order, interrupted heads and reservations, reclamation           |
| `read-write-contention` |   100,000 |        `170` | The same with three readers to a writer, who must both proceed, and readers that join when a writer leaves |
| `barrier-generations`   |   100,000 |        `169` | 100,000 rounds, some broken by an interruption or a reset, with late interruptions between them            |
| `latch-waiters`         |   100,000 |        `170` | 100,000 waits, most of them interrupted, around independent reports, wakeup order and reclamation          |
| `task-group-children`   | 1,000,000 |          `0` | Successful children in sequence beside 512 live ones and 10 failures, reclamation and heap growth          |
| `task-group-trees`      |   100,000 |        `174` | Nested groups that fail, are cancelled and settle late, compared with a model after each step              |
| `pool-lifecycle`        |   110,000 |        `180` | Late creation and validation, handoff, expiry, cleanup failure, resize, reconciliation and close           |
| `keyed-sequence`        | 1,000,000 |          `0` | New keys locked in sequence beside 64 held keys and a hot one, reclamation and heap growth                 |
| `keyed-transitions`     |   100,000 |        `185` | Random callers of hot and independent keys, compared with a model of each key after each step              |
| `flight-sequence`       | 1,000,000 |          `0` | The same as `keyed-sequence` for flights, whose hot key runs one callback for two callers                  |
| `flight-callers`        |    40,000 |        `185` | Four crowds of 10,000 callers on one key, departures, late work and one replacement                        |
| `flight-transitions`    |   100,000 |        `185` | Random calls, departures and late work on many keys, compared with a model after each step                 |
| `queue-storm`           |   100,000 |        `255` | Interruptions around handoffs with and without a buffer, one owner for each value, order, reclamation      |
| `queue-scheduling`      |   100,000 |        `255` | Aging, groups, selection, eviction and expiration with late timers, compared with a list after each step   |
| `queue-backpressure`    |   100,000 |        `255` | Pauses and recovery at watermarks while producers leave and queues close, bounds and reclamation           |

The suite reports an operation count for each workload and refuses to pass one below its documented minimum. The remaining extended workloads in the [Phase 5 table](../../docs/phase-5.md#model-and-stress-gates) join this fixture as their primitives are delivered.

`semaphore-transitions` counts only successful acquisitions, releases and resizes. It alternates high and low demand, and fails if the queue never filled, never emptied or no reservation was interrupted, because defects hide in those states. Progress assumes that every owner eventually releases and that the capacity returns to the maximum.

`barrier-generations` counts completed and broken rounds, and fails unless rounds ended in all three ways. After each completed round it aborts the signals of the released participants, which must leave the next round alone.

The two lock workloads count callers served while others waited. They keep 64 callers waiting, release a random owner or interrupt a caller at each step, and check that exactly the callers whose turn it is hold the lock. No writer can starve, because nobody passes a waiting caller. Writers transfer between two balances for as long as they hold the lock, so any overlap shows as an unfinished or changed account. Progress assumes that every owner eventually releases.

`latch-waiters` counts waits. An interrupted wait must leave the count alone, and the latch must wake exactly those left once its reports arrive. The last latch is probed for retention before it opens, because opening would hide interrupted waits that it still kept.

`task-group-children` keeps one group open for the whole run and checks it after every tenth of the children. By then the group must have let go of every successful child, value and handle, and must still hold the reason of each failure. A limit on heap growth catches records that hold none of those objects, such as a list of finished children. When the join is waiting for its last child, the group must have let go of the others too.

`task-group-trees` counts children, including nested groups. It nests up to three groups deep in either failure mode, and joins, cancels and spawns into them at random. Children end at once, on cancellation or only when released, and a tracked child can outlive its outcome. After each step every child and group must have ended exactly as the rules say, or still be pending. The run fails unless live children met explicit cancellations, interruptions and sibling failures, and it included late settlements, nested groups and refused children. Progress assumes that every child is eventually released.

This workload records no error stacks. V8 keeps the callers of an error reachable until its `stack` is read, so the failures that a finished group must keep would look like retained children.

`pool-lifecycle` follows one slot in the [pool model](../../models/pool/README.md) for 10,000 rounds. For both creation and validation it counts interruption, arrival of a replacement waiter, handoff and return. Expiry, failed destruction and reconciliation add three transitions. The seed places shrink before or after cleanup fails. Progress assumes late work settles, the borrower returns, independent cleanup permits reconciliation and capacity grows again. Every 2,000 rounds the open pool must release prior resources, abandoned waits, leases and failure records. The report gives the largest retained count across these cumulative checks. A final owner returns during shutdown.

`keyed-sequence` and `flight-sequence` use half object keys and half strings and numbers. Each key must run its callback once, keep its outcome and be forgotten as soon as the caller learns of it, even if the callback fails. Another key is used by two callers at once after every eighth. Every tenth of the run, earlier keys and outcomes must be collectable while the independent keys are still in use, and the heap must not have grown.

Heap growth is measured from the lowest reading so far, and counts only if it survives further collections. The heap includes whatever else the process allocates, so a single reading can be far too high.

`keyed-transitions` counts callers served. Half of them use 4 hot keys and the rest 256 independent ones. A cold key that is free comes back half the time, and otherwise a new object replaces it. Half of the callers hold a permit and half run a callback. An interruption ends a wait or a reservation, but a callback that has started must keep its capacity until it finishes, and its caller must receive its result or error. After each step exactly the callers whose turn it is must own capacity, and every key in use must be counted. When a forgotten key is in use again, a permit from before is released once more, which must leave the replacement alone. Progress assumes that every owner eventually releases.

`flight-callers` counts calls. In the first two crowds half of the callers leave, including the one whose work runs. The others must share its result or error by reference, and the live flight must have let go of those that left. The third crowd leaves entirely, which must abort the signal at the last departure and not before, and must not leave its waits behind. Its work carries on, so a fourth crowd must wait. When the abandoned work ends, exactly one replacement must start, with the work of the first caller still waiting.

`flight-transitions` counts calls on the same mixture of keys. Half of the work stops when asked and the rest ignores its signal. After each step the calls of the work, the signals of outstanding work and the public counts must match the model, so work that overlaps for a key or starts twice fails at once. The run fails unless callers shared flights, crowds abandoned them, others queued behind them and left again, and abandoned work ended both early and late. Progress assumes that all work eventually ends. Flights have no order to be fair in, except that the first caller still queued supplies the replacement.

The three queue workloads run until they have counted the documented minimum, and fail if a run never reached one of the situations that it lists in its `coverage` trace entry. They number the values that producers offer, and each value must end up in exactly one place: with a consumer, back with its producer or with `onDiscard`. Between steps, the queue and its waiting producers must hold exactly the others.

`queue-storm` counts calls. In each round, a crowd of 500 consumers and then one of 500 producers waits on a queue, which has no buffer in every other round. In random order, half of each crowd is interrupted while the other side arrives. Signals, scopes and deadlines whose timers never fire interrupt calls before, during and just after a handoff. Some of their abort listeners enqueue, dequeue or end the queue themselves. Values must be received in the order they were offered. This workload records no error stacks either, because its scopes keep their errors.

`queue-scheduling` counts offers, attempts to take a job and steps in time. Three long-lived queues each serve a third of them: one evicts the lowest of its aging priorities, one ages priorities within fair groups, and one asks a scheduler about each group, during which time can pass. Timers are up to four seconds late. Every result must follow from the jobs that are still live, including which ones an arrival evicts. No group may run ahead of another that has live jobs by more than the [documented bound](../../packages/admission/README.md#sharing-between-groups). Progress assumes that consumers keep asking and that priorities and lifetimes are limited.

`queue-backpressure` counts producers, which wait for readiness before they create a value. The consumer is too slow and too fast in turn. Pauses and recoveries must alternate at their own marks, and the bounds must hold after each step. Half of the queues then recover, which must resume intake and serve every producer that is left. The others are closed or disposed while producers wait, which must end every wait at once. Progress assumes that the consumer keeps taking values.

### Unsupported cases

The lock workloads exclude callers that wait for a lock they already hold, because these make no progress however fairly the lock is released:

- A caller that acquires a [mutex](../../packages/sync/README.md#mutexes) again waits for itself.
- A caller of a [read-write lock](../../packages/sync/README.md#read-write-locks) that holds a read permit and waits to write waits for itself. So does a writer that waits to read or write.
- A reader that reads again waits behind any writer that arrived in between, which waits for the first read.

The primitives do not detect these. [`mutex.portable.test.ts`](../../packages/sync/tests/mutex.portable.test.ts) and [`read-write-lock.portable.test.ts`](../../packages/sync/tests/read-write-lock.portable.test.ts) check that such a wait ends only when it is interrupted, and that the lock is free afterwards.

## Seeds and failure traces

Each successful run prints its workload name, seed and operation count:

```text
PASS signal-waiters seed=0 operations=100000 retained=0
PASS cancellation-storm seed=161 operations=100000 retained=0
PASS semaphore-cycles seed=0 operations=1000000 retained=0
```

A workload that uses randomness must take its source from `createSeededRandom(seed)` from `@resiliencejs/schedule/testing`, so the same seed replays the same decisions on every host. Seeds are unsigned 64-bit integers; `--seed` overrides the default seed for every selected workload.

Each workload records bounded actions in a `FailureTrace` ring buffer. A failure prints the invariant, the tail of the trace and a replay command with the exact seed:

```text
FAIL signal-waiters seed=0
Error: Retained 64 tracked objects after quiescence (limit 32)
Trace (last 5 of 5 recorded actions):
  #1 queue waiters=100000
  #2 set waiters=100000
  #3 waiting remaining=100000
  #4 quiescent fulfilled=100000 rejected=0 orderMismatches=0
  #5 retained retained=64 limit=32
Replay: pnpm check:stress signal-waiters --seed 0
```

The same report is saved to `failures/<workload>-<seed>.txt` in this fixture, which Git ignores. Replay it on the revision that failed.

The seeded decision sequence and the final trace entries are reproducible. Host GC scheduling is not; a retention failure should be replayed before investigating. Each workload runs with a 60 s watchdog, so a lost wakeup or interruption reports a timeout trace instead of hanging the command. The fixture's own tests in `tests/harness.test.ts` cover seed parsing, shuffled replay, bounded traces, the watchdog, the heap growth check and the replayable failure report. `tests/semaphore.test.ts`, `tests/lock.test.ts`, `tests/barrier.test.ts`, `tests/latch.test.ts`, `tests/task-group.test.ts`, `tests/pool.test.ts`, `tests/keyed.test.ts`, `tests/flight.test.ts` and `tests/queue.test.ts` run their workloads at a small size against primitives with a known defect, and check that each fails with the same report on replay.

## Portable and host-specific checks

Normal CI keeps smaller versions of these workloads:

- [`packages/sync/tests/stress.portable.test.ts`](../../packages/sync/tests/stress.portable.test.ts) runs on all supported hosts. It verifies queued wakeup order, reset behavior, per-waiter interruption reasons, progress after a storm, the results of nested task groups, reclamation of 10,000 keys and the replacement of an abandoned flight without relying on GC or host memory APIs.
- [`packages/sync/tests/semaphore.property.portable.test.ts`](../../packages/sync/tests/semaphore.property.portable.test.ts) runs on all supported hosts. It compares short random sequences with the checked model and drains queues of 100,000 callers.
- [`packages/sync/tests/barrier.property.portable.test.ts`](../../packages/sync/tests/barrier.property.portable.test.ts) runs on all supported hosts. It compares short random sequences of barrier rounds with the rules of the checked model.
- [`packages/sync/tests/read-write-lock.property.portable.test.ts`](../../packages/sync/tests/read-write-lock.property.portable.test.ts), [`mutex.portable.test.ts`](../../packages/sync/tests/mutex.portable.test.ts) and [`countdown-latch.property.portable.test.ts`](../../packages/sync/tests/countdown-latch.property.portable.test.ts) run on all supported hosts. They check short random sequences for exclusive updates, arrival order and independent interruption.
- [`packages/sync/tests/keyed-semaphore.property.portable.test.ts`](../../packages/sync/tests/keyed-semaphore.property.portable.test.ts), [`keyed-mutex.property.portable.test.ts`](../../packages/sync/tests/keyed-mutex.property.portable.test.ts) and [`singleflight.property.portable.test.ts`](../../packages/sync/tests/singleflight.property.portable.test.ts) run on all supported hosts. They compare short random sequences on three keys with the checked models, or check them for lost updates.
- [`packages/sync/tests/retention.node.test.ts`](../../packages/sync/tests/retention.node.test.ts) is Node.js-only. It uses `WeakRef` and forced GC to check that waiter promises are collected while the signal and interruption sources remain live, and that a task group forgets successful children while another runs.
- [`packages/admission/tests/stress.portable.test.ts`](../../packages/admission/tests/stress.portable.test.ts) and [`composition.property.portable.test.ts`](../../packages/admission/tests/composition.property.portable.test.ts) run on all supported hosts. They account for every value in a storm of 1,000 producers, and compare short random sequences that use most queue features at once with their rules.
- [`packages/admission/tests/retention.node.test.ts`](../../packages/admission/tests/retention.node.test.ts) is Node.js-only. It checks that queues release values and waits, including those of producers that gave up or met a closing queue under backpressure.

Keep deterministic progress and conservation checks in portable tests. Put `WeakRef`, forced GC, `process.memoryUsage()` or other host-specific retention probes in a `*.node.test.ts` file or in this fixture; never in a portable test. The stress fixture probes retention only after quiescence, with all owners still reachable, and allows `RETAINED_LIMIT` stack references so an optimizer cannot cause a false failure.

## Adding a workload

1. Add `src/workloads/<name>.ts` exporting a `Workload` from `../harness.ts`. Give it a unique `name`, a `description`, the documented `minimum`, a fixed default `seed` (`0n` if deterministic) and a `run({ seed, trace })` callback. Take the size as an argument, as the semaphore workloads do, so that a test can run it small.
2. Exercise only public package entry points. Record the bounded actions needed to understand a failure with `trace.record(action, values)`; throw an `Error` when an invariant fails. `executeWorkload` adds the report, bounds check, trace and replay command.
3. Check conservation, progress under the stated assumptions and cleanup at quiescence. Use `createRetentionProbe()` for the host-specific WeakRef/GC check, then keep owners reachable while counting and verify the primitive still works after quiescence.
4. Register the workload in `src/workloads/index.ts`.
5. Add a smaller deterministic regression to the owning package under `packages/*/tests/*.portable.test.ts`, and keep any host-specific probe in a separate `*.node.test.ts` file. Update `docs/phase-5.md` only when the public plan changes.
6. Add or update a test for any new seed order, trace or invariant helper in `tests/harness.test.ts`, or beside the other tests of its primitive, update the table above, and run `pnpm check:stress <name>` plus `pnpm check`.
