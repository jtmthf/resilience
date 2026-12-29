# Concurrency stress

`pnpm check:stress` runs the extended concurrency workloads from the [Phase 5 stress gate](../../docs/phase-5.md#model-and-stress-gates). It checks progress, exact outcomes, conservation, cleanup and bounded retention after quiescence at sizes too large for normal CI. Wall-clock performance stays in [`pnpm bench`](../bench/README.md); bounded protocol exploration stays in [`pnpm check:models`](../../models/README.md).

```sh
pnpm check:stress                         # every workload, default seeds
pnpm check:stress signal-waiters          # select by name
pnpm check:stress cancellation-storm --seed 161
```

Run it after changing synchronization primitives or the cancellation and wait machinery. It needs Node.js with `--expose-gc`, which the fixture's `stress` script supplies.

## Workloads

| Workload                |   Minimum | Default seed | What it checks                                                                                  |
| ----------------------- | --------: | -----------: | ----------------------------------------------------------------------------------------------- |
| `signal-waiters`        |   100,000 |          `0` | 100,000 simultaneous waits, arrival-order wakeup, reset and reclamation                         |
| `cancellation-storm`    |   100,000 |        `161` | 100,000 interruptions through signals and scopes in seeded order, reclamation                   |
| `semaphore-cycles`      | 1,000,000 |          `0` | Sequential weighted acquisitions, exact counts after each step, reclamation                     |
| `semaphore-transitions` | 1,000,000 |        `165` | Random acquires, releases and resizes with interruptions, compared with a model after each step |
| `semaphore-waiters`     |   100,000 |        `165` | 100,000 simultaneous weighted waiters, arrival order, capacity and reclamation                  |
| `semaphore-storm`       |   100,000 |        `165` | 100,000 interruptions in seeded order around waiters that must still be served in arrival order |
| `barrier-generations`   |   100,000 |        `169` | 100,000 rounds, some broken by an interruption or a reset, with late interruptions between them |

The suite reports an operation count for each workload and refuses to pass one below its documented minimum. The remaining extended workloads in the [Phase 5 table](../../docs/phase-5.md#model-and-stress-gates) join this fixture as their primitives are delivered.

`semaphore-transitions` counts only successful acquisitions, releases and resizes. It alternates high and low demand, and fails if the queue never filled, never emptied or no reservation was interrupted, because defects hide in those states. Progress assumes that every owner eventually releases and that the capacity returns to the maximum.

`barrier-generations` counts completed and broken rounds, and fails unless rounds ended in all three ways. After each completed round it aborts the signals of the released participants, which must leave the next round alone.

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

The seeded decision sequence and the final trace entries are reproducible. Host GC scheduling is not; a retention failure should be replayed before investigating. Each workload runs with a 60 s watchdog, so a lost wakeup or interruption reports a timeout trace instead of hanging the command. The fixture's own tests in `tests/harness.test.ts` cover seed parsing, shuffled replay, bounded traces, the watchdog and the replayable failure report. `tests/semaphore.test.ts` and `tests/barrier.test.ts` run their workloads at a small size against primitives with a known defect, and check that each fails with the same report on replay.

## Portable and host-specific checks

Normal CI keeps smaller versions of these workloads:

- [`packages/sync/tests/stress.portable.test.ts`](../../packages/sync/tests/stress.portable.test.ts) runs on all supported hosts. It verifies queued wakeup order, reset behavior, per-waiter interruption reasons and progress after a storm without relying on GC or host memory APIs.
- [`packages/sync/tests/semaphore.property.portable.test.ts`](../../packages/sync/tests/semaphore.property.portable.test.ts) runs on all supported hosts. It compares short random sequences with the checked model and drains queues of 100,000 callers.
- [`packages/sync/tests/barrier.property.portable.test.ts`](../../packages/sync/tests/barrier.property.portable.test.ts) runs on all supported hosts. It compares short random sequences of barrier rounds with the rules of the checked model.
- [`packages/sync/tests/retention.node.test.ts`](../../packages/sync/tests/retention.node.test.ts) is Node.js-only. It uses `WeakRef` and forced GC to check that waiter promises are collected while the signal and interruption sources remain live.

Keep deterministic progress and conservation checks in portable tests. Put `WeakRef`, forced GC, `process.memoryUsage()` or other host-specific retention probes in a `*.node.test.ts` file or in this fixture; never in a portable test. The stress fixture probes retention only after quiescence, with all owners still reachable, and allows `RETAINED_LIMIT` stack references so an optimizer cannot cause a false failure.

## Adding a workload

1. Add `src/workloads/<name>.ts` exporting a `Workload` from `../harness.ts`. Give it a unique `name`, a `description`, the documented `minimum`, a fixed default `seed` (`0n` if deterministic) and a `run({ seed, trace })` callback. Take the size as an argument, as the semaphore workloads do, so that a test can run it small.
2. Exercise only public package entry points. Record the bounded actions needed to understand a failure with `trace.record(action, values)`; throw an `Error` when an invariant fails. `executeWorkload` adds the report, bounds check, trace and replay command.
3. Check conservation, progress under the stated assumptions and cleanup at quiescence. Use `createRetentionProbe()` for the host-specific WeakRef/GC check, then keep owners reachable while counting and verify the primitive still works after quiescence.
4. Register the workload in `src/workloads/index.ts`.
5. Add a smaller deterministic regression to the owning package under `packages/*/tests/*.portable.test.ts`, and keep any host-specific probe in a separate `*.node.test.ts` file. Update `docs/phase-5.md` only when the public plan changes.
6. Add or update a test for any new seed order, trace or invariant helper in `tests/harness.test.ts`, or beside the other tests of its primitive, update the table above, and run `pnpm check:stress <name>` plus `pnpm check`.
