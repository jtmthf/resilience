# Phase 5 · Synchronization and resource ownership

[Phase 5 specification and implementation tickets](https://github.com/jtmthf/resilience/issues/154) cover [roadmap tasks 38–48](roadmap.md). This document describes the planned behavior.

## Public surface

Build tasks 38–48 in `@resiliencejs/sync` using time and cancellation without requiring execution. Use public classes, positional arguments for obvious required values and named options for additional configuration.

Under [ADR 0015](adr/0015-bound-core-to-portable-execution.md), measure installation and bundle impact before re-exporting `Permit`, `Semaphore`, `Mutex`, `TaskGroup`, `withTaskGroup` and `Singleflight` from `@resiliencejs/core`. Verify shared type and runtime identities. Keep the remaining synchronization APIs in sync.

Adopt ES2024 for source, build targets and consumer declarations. Update compatibility fixtures and document the higher consumer baseline in release notes. Keep explicit resource management and optional Temporal support. The existing five-host probes already cover `Promise.withResolvers()`.

### Shared conventions

Expose a shared public `WaitOptions` using host-independent signal types. Interruptible operations accept `signal`, `scope` or both. Preserve the first applicable interruption and existing cancellation and deadline errors. Obtain deadlines from scopes. Accept duration strings and `Duration` values, parse once at construction and preserve exact arithmetic. Reject bare numeric durations.

Use `ClosedError`, `BrokenBarrierError` and `LeaseReleasedError` for closure, broken generations and use after release. Preserve application errors. Use `TypeError` for invalid types and `RangeError` for invalid ranges. Constructors and synchronous methods throw. Promise-returning methods reject, except that spawning into a closed group throws synchronously.

From Phase 5 onward, compile and test examples against built exports for each primitive. Cover basic use, cancellation and disposal where applicable, realistic composition and inference. Document unsupported usage and provide a guide to choosing primitives. Keep counters cheap and diagnostics opt-in. Avoid unused identities, stack capture, timestamps and event allocation. Phase 11 covers tracing and metrics.

## Deferred promises (38)

`new Deferred<T>()` exposes a native `promise` and a read-only `resolved` flag. The first `resolve` or `reject` returns true and later calls return false. Resolving with a pending promise commits immediately, even if that promise eventually rejects. The controller is non-thenable. Leave rejection reporting to the host and omit cancellation, timers and disposal.

## Signals and conditions (39)

`AsyncSignal` defaults to manual reset. Calling `set()` wakes all waiters and keeps the signal set until `reset()`. With `{ autoReset: true }`, one waiter consumes the signal. If interruption wins before commitment, pass the indication to the next waiter or remember it. Without a waiter, repeated sets coalesce into one pending indication.

`Condition.waitUntil(predicate, options)` evaluates a synchronous predicate immediately and rechecks it on notification. Register interest without suspending between the check and registration. Support `wait()`, `notifyOne()` and `notifyAll()` without retaining notifications for future waiters. No mutex is required.

`notifyOne()` selects the oldest eligible waiter. Reject a waiter whose predicate throws and continue searching. Selection can take O(n) for mixed predicates and takes O(1) for plain waits.

## Acquisition and release (40–43, 46, 48)

Lead with callback helpers that infer synchronous and asynchronous results and release on every exit. Recheck interruption immediately before invocation. If interrupted, release without calling work. Once invoked, work cooperates with cancellation and the helper holds ownership until work finishes. Also support lexical disposal and manual release. Only issuers can create permits and leases. Permit release is synchronous. A permit exposes `released`. Only the first release returns true and restores capacity. Disposal after release is harmless.

Accept a signal or cancellation scope for waits. Preserve reasons and deadline semantics. Check interruption before immediate acquisition and again before a pending grant becomes owned. Remove interrupted waiters promptly and return interrupted grants. [Ownership survives cancellation](adr/0023-preserve-ownership-after-cancellation.md).

Where supported, synchronous `tryAcquire()` respects queue order, returns `undefined` on contention and throws for invalid arguments. Closing a primitive rejects pending and future acquisitions and detaches subscriptions. Existing permits remain valid. Separate closure from draining where cleanup is asynchronous.

Allow unlimited live demand. Bound bookkeeping per waiter and reclaim it when the wait ends. Phase 6 owns admission limits, overload behavior and configurable scheduling.

## Weighted semaphore (41)

`new Semaphore(capacity, { maxCapacity })` accepts nonnegative safe integer capacity up to an immutable positive safe integer maximum. The maximum defaults to the initial capacity when positive. Starting at zero requires an explicit maximum. Acquisition weight defaults to one and must be a positive safe integer within the maximum. Use `acquire({ weight })` or `run(work, { weight })`. A single permit releases the whole weight.

`resize()` immediately changes capacity. Shrinking preserves existing owners, even above the new capacity. Growing reconsiders the queue immediately. [Strict FIFO](adr/0024-preserve-arrival-order-for-weighted-acquisitions.md) allows a request to wait for future growth. Expose read-only snapshots of `capacity`, `available`, `inUse`, `pending` and `closed`.

Resizing preserves pending grants. Subtract both held and reserved weight from capacity to find availability, clamped at zero. Any excess counts as overcommitment. Interruption or closure can still reclaim reservations.

Require constant-time uncontended acquisition, enqueue, individual waiter unlinking and uncontended release for semaphores and locks. Allocate queue infrastructure on contention. Granting k requests costs O(k) and closing with n waiters costs O(n). Measure cancellation storms separately.

## Locks (42–43)

`Mutex` uses a fixed single-unit semaphore with `runExclusive()`, `acquire()` and `tryAcquire()`. Omit weights and resizing. Recursive acquisition is unsupported and can deadlock. Avoid ambient owner tracking.

`ReadWriteLock` offers `read()` and `write()` helpers, `acquireRead()` and `acquireWrite()`, and synchronous `tryAcquireRead()` and `tryAcquireWrite()`. Batch consecutive readers in arrival order. Once a writer queues, new readers wait behind it. To change modes, release, reacquire and revalidate shared state. Holding a read permit while waiting for a write permit can deadlock.

Both locks release on callback failure and preserve the error. The lock remains usable. The application owns recovery of the protected state.

## Coordination (44)

`Barrier` takes a fixed positive participant count. Each successful generation releases all participants in `arriveAndWait()` and starts a fresh round. An interrupted participant receives its original interruption and breaks the generation. Peers receive a `BrokenBarrierError` with the interruption as its cause. [Phase 6](roadmap.md) revisits dynamic membership.

Expose `broken` and reject arrivals after breakage until explicit `reset()`. Reset breaks an occupied generation before opening its successor.

`CountdownLatch` opens permanently at zero. Interrupting `wait()` leaves the count unchanged. Calling `countDown()` after completion returns false.

## Task groups (45)

Lead with `withTaskGroup(async group => …)`. On normal return, join before returning the callback result. On throw, cancel unfinished children and drain before propagating failure. For explicit control, support `await using group = new TaskGroup()`. Asynchronous disposal cancels and drains idempotently.

`spawn(work)` registers the child before invoking it immediately. Infer the result of synchronous and asynchronous work as a native promise. Accept zero-argument work or supply a lightweight context with `signal` and `deadline`. Create cancellation machinery on demand where semantics permit. Keep concurrency limits in Phase 6.

Observe failures even when nobody awaits a child. Catching the returned promise leaves the group failure intact. Handle expected failures inside the child. The default `failureMode: 'cancel'` requests sibling cancellation on the first unexpected failure. In `'collect'` mode siblings continue. After draining, propagate one failure unchanged or combine independent failures in spawn order in an `AggregateError`. Exclude consequential sibling cancellations and retain genuine failures during cancellation.

`join()` permanently closes membership and waits for quiescence. Repeated joins share the terminal result. Independent failures take precedence over cancellation. Otherwise explicit cancellation rejects the join with its reason and ordinary completion fulfills it. Cancellation solely for disposal lets disposal succeed unless an independent failure occurred. A signal or scope can interrupt an individual join without abandoning children. `cancel()` closes membership and requests cancellation immediately. Reject new spawns synchronously once closed. If a child ignores cancellation indefinitely, the group remains outstanding.

Disposal reports group failure unless an explicit join already delivered it. An interrupted join does not count as delivery.

Keep ordinary tasks independent of the execution kernel. `group.track(() => pipeline.start(work, { parent: context }))` reserves membership before invoking the factory. Use a minimal structural contract, infer the success type, observe outcomes for failure propagation, forward cancellation and track handles through [quiescence](adr/0025-join-task-groups-through-quiescence.md).

Remove finished children promptly. Keep only outstanding work and required failure information. Compare against handwritten `Promise.all()` and `Promise.allSettled()` for single synchronous and asynchronous children, fan-out at 10, 100 and 1,000, sequential churn, bulk cancellation, sibling failure and nested groups.

## Resource pools (46)

Infer `ResourcePool<T>` from `create`. Accept synchronous and asynchronous lifecycle callbacks. Lead with `pool.use((resource, lease) => …)` and support `await using lease = await pool.acquire()`. A lease exposes `value`, `released`, `release()` and `invalidate()`. Release and invalidation are idempotent. Lease release always returns a promise, even for a healthy resource returned synchronously. Reading the value after release throws. Using a saved reference after release is unsupported.

An application error alone leaves the resource reusable. Invalidation marks it for destruction on release while preserving access during unwinding. Prefer an explicit `destroy` callback, then asynchronous disposal, then synchronous disposal. Resources without cleanup needs are valid.

### Capacity and reuse

Require a positive initial `max`. Retain a minimum of zero by default. Construction starts no work or timers. Create on demand or through explicit `warmup(count)`. Serve callers in FIFO order and reuse the most recently returned idle resource first.

Count each slot exactly once from reservation for creation through destruction, including validation and handoff. Shrinking via `resize()` can temporarily leave more occupied slots than capacity. Retire excess idle resources immediately and excess leases on return. Preserve borrowers and suspend creation until space opens. Growth reconsiders waiting demand.

Run optional `validate` before lending a recycled resource. Discard unhealthy candidates and allow fresh creation when capacity permits. An interrupted wait leaves the pool tracking outstanding validation. Never lend the candidate during validation. Afterward, recirculate a healthy resource or destroy an unhealthy one, respecting shutdown and capacity. Trust a fresh resource and propagate factory failure without implicit retries. If acquisition is interrupted, stop the caller's wait, signal the factory and keep tracking its work. Route a late resource to another waiter, idle storage or destruction as appropriate.

[Quarantine a slot after failed destruction](adr/0027-quarantine-failed-pool-destruction.md) until explicit reconciliation or closure. Expose the quarantined count, reduced usable capacity and diagnostics identifying each failure. Restore a slot exactly once on explicit confirmation of independent destruction. Never retry destruction or replace the resource automatically.

Measure `idleTimeout` from return using injectable monotonic time. Arm at most one timer for the next expiration, disarm it when unnecessary and recheck expiry before reuse. Avoid periodic scans.

### Shutdown and diagnostics

`close()` stops admission immediately, rejects waiters, requests cancellation of interruptible lifecycle work, destroys idle resources and retires leases on return. Both close and asynchronous disposal wait for all tracked work. Interrupting a close wait leaves cleanup running. Surface lifecycle failures through explicit diagnostics and outstanding shutdown failures through close. Preserve [application outcomes](adr/0009-separate-cleanup-failures-from-execution-outcomes.md).

Expose constant-time `size`, `capacity`, `usableCapacity`, `idle`, `leased`, `pending`, `creating`, `validating`, `destroying`, `quarantined` and `closed` snapshots. Avoid unused instrumentation. Benchmark warm acquisition and release without validation, callback use, lease disposal, cold creation, validation and replacement, contention, cancellation storms, expiration, shutdown and long-running memory stability.

## Singleflight (47)

`Singleflight<K, T>.run(key, work, options)` reserves the key before invoking the first caller's work. Concurrent callers share the same result reference or original error. Their callbacks never run. Remove completed flights immediately, with no cache. Avoid sharing exclusive leases or recursively waiting on the same key.

Give work an independent cancellation scope. The initiating caller has the same rights as every other waiter. Only the last departure requests cancellation on behalf of waiters. [Keep the key until the work finishes](adr/0026-retain-cancelled-flights-until-work-finishes.md). New arrivals wait independently for a fresh execution and never inherit the abandoned flight's result or cancellation.

Expose `size`, `pending` and `closed`. Close and asynchronous disposal reject new callers, interrupt waiters, request cancellation of active work and drain before completing. Omit forced key removal.

## Keyed synchronization (48)

`KeyedMutex<K>.runExclusive(key, work)` and `KeyedSemaphore<K>.run(key, work)` apply the corresponding acquisition, disposal, cancellation and fairness rules independently per key. Use native Map equality for keyed primitives and singleflight. All semaphore keys share one capacity configuration. Keep underlying primitives private.

Allow unlimited active keys. Remove idle entries immediately once no owner, reservation or waiter remains. Close every key on global closure, reject pending and future requests, return grants and preserve owners through release. Callers acquiring several keys must use a consistent order. The [roadmap](roadmap.md) tracks active-key limits, atomic multi-key acquisition and per-resource configuration.

Model successive generations of a key. Late cleanup must never remove a replacement entry. Test randomized interleavings for independent cancellation, exclusive ownership, eventual reclamation and non-overlapping flights. Stress one million sequential keys, object key release, hot keys, independent keys, thousands of callers on one flight, cancellation and rejoining, rapid recreation and uncooperative work. Benchmark against handwritten Map implementations, including repeated reuse of a small key set.

## Verification

The [semaphore model](../models/semaphore/README.md) checks handoff, weights, resizing and closure ahead of the implementation. Run bounded checks in CI for synchronization changes and larger explorations separately. Demonstrate counterexamples by breaking critical rules and check corresponding safety properties against real code with fast-check.

Keep #140's original no-idle-permit check for unit weights at fixed capacity. For weighted FIFO, after scheduling finishes, the queue is empty or its head needs more than the available capacity. Always check conservation, unique release, grant recovery and preservation of ownership. Progress assumes fair scheduling, eventual release and sufficient capacity for each head request, or interruption or closure that ends its wait.

Use transition and property tests for deferred promises, signals and conditions. Before implementing automatic reset, specialize the handoff model to check that cancellation neither loses nor duplicates a notification. Model exclusion and starvation for locks, participant cancellation and generations for barriers and latches, joining and child lifetimes for groups, capacity and shutdown for pools, independent waits for singleflight and reclamation for keyed synchronization.

Exercise an HTTP client with coalesced reads, resource reuse, concurrency limits and a shared deadline. Let an attempt ignore cancellation while a retry is ready. Exercise exclusive updates and key reclamation with keyed accounts. Stress cancellation and reacquisition, checking for lost capacity, deadlock under supported usage and retained waiters after demand subsides.

## Performance from Phase 5 onward

Keep the five [Phase 4 benchmarks](https://github.com/jtmthf/resilience/pull/147). Use repeatable relative comparisons on the same machine and deterministic complexity checks. Compare new primitives with handwritten equivalents and established libraries. Avoid queue allocation, unnecessary promises and unused subscriptions or timers on uncontended paths. Aim for constant-time enqueue, dequeue and cancellation removal where semantics permit.

Extend the [benchmark fixture](../fixtures/bench/README.md) with versioned baselines. Record revision, machine, runtime, median, range, allocation estimate and the guarantees of each comparison. Check equivalent work before measuring. Evaluate async-mutex and async-sema for locking, generic-pool and tarn for pooling, and p-memoize with caching disabled for singleflight. Keep competitors private to the fixture. Compare deferred promises with native Promise.withResolvers(), task groups with native promise composition and keyed primitives with handwritten maps.

Investigate a 5% slowdown in any existing execution scenario or established synchronization hot path, a 10% loss of contended throughput or a 10% increase in allocation per operation. Repeat on the same idle machine and Node version. Require justification before merging a confirmed regression. Keep timing comparisons off shared CI runners. Block deterministic complexity violations and unexpected retained state after quiescence automatically.

Apply [ADR 0020](adr/0020-create-an-operation-when-something-needs-it.md) to optional features. Avoid unnecessary suspension, diagnostic records, timers, subscriptions and queues. Test behavioral equivalence whenever a fast path has separate control flow.

## Model and stress gates

For each selected protocol, define transitions, safety invariants and progress assumptions before implementation. Check the bounded model, break critical rules to obtain counterexamples, then implement and test corresponding properties. Keep regression traces. Record the explored bounds with results.

Keep models outside published packages under `models/<protocol>/`. Document tooling and reproduction in `models/README.md` and map each protocol's transitions to code and tests locally. Write them in [TLA+](adr/0028-model-synchronization-protocols-in-tla.md), chosen after modeling the semaphore in both TLA+ and Quint for [#140](https://github.com/jtmthf/resilience/issues/140). Require safety and liveness checks for each protocol.

Keep `pnpm check` and `pnpm check:compat` intact. `pnpm check:models` checks the bounded models in a separate CI job for synchronization changes. Run larger explorations by name. Keep representative regression and property tests in normal CI. Provide `pnpm check:stress` with reproducible seeds and failure traces. Check conservation, supported progress, cleanup and retention throughout these minimum workloads.

| Extended workload                                |   Minimum |
| ------------------------------------------------ | --------: |
| Sequential permit acquisition and release cycles | 1,000,000 |
| Simultaneously queued waiters                    |   100,000 |
| Interruptions in one cancellation storm          |   100,000 |
| Random acquire, release and resize transitions   | 1,000,000 |
| Sequential unique keys                           | 1,000,000 |
| Callers sharing one flight                       |    10,000 |
| Sequential task group children                   | 1,000,000 |
| Pool lifecycle transitions                       |   100,000 |
| Barrier generations                              |   100,000 |

## Delivery order

Each increment includes documentation, tests, applicable models and performance evidence.

| Increment | Tasks       | Deliverable                                                                                             |
| --------- | ----------- | ------------------------------------------------------------------------------------------------------- |
| 1         | Foundation  | Adopt ES2024, set up sync, compatibility checks and benchmarks.                                         |
| 2         | 38          | Deliver deferred promises.                                                                              |
| 3         | 39–41       | Compare TLA+ and Quint, model ownership and establish verification tooling.                             |
| 4         | 39          | Deliver signals and conditions.                                                                         |
| 5         | 40–41       | Deliver permits and weighted resizable semaphores.                                                      |
| 6         | 42–43       | Exercise account updates with one mutex as the first adoption target, then deliver the read-write lock. |
| 7         | 44          | Deliver barriers and countdown latches.                                                                 |
| 8         | 45          | Deliver task groups and handle integration.                                                             |
| 9         | 46          | Deliver resource pools.                                                                                 |
| 10        | 47          | Deliver singleflight.                                                                                   |
| 11        | 48          | Deliver keyed synchronization and revisit account updates with independent keys.                        |
| 12        | Integration | Verify core exports, executable guide, reference workloads and release readiness.                       |

## Exit criteria

- [x] Tasks 38–48 work independently with documented ownership, interruption, disposal and unsupported usage.
- [x] ES2024 adoption is documented. Verify all five runtime families, inference, public declarations, core identity and packed installation.
- [x] Record the TLA+ and Quint comparison in an [ADR](adr/0028-model-synchronization-protocols-in-tla.md). Check selected protocols and corresponding implementation properties.
- [x] Stress workloads demonstrate conservation, progress under stated assumptions and bounded retention.
- [x] Preserve Phase 4 performance and benchmark new hot paths against comparable alternatives.
- [x] Compile and run the developer guide and both integration workloads.
- [x] Account for deferred capabilities on the roadmap and complete an internal release rehearsal.

## Exit evidence

Checked on 2026-12-29 for [#187](https://github.com/jtmthf/resilience/issues/187) at 2fc9e27, on Node.js 26.15.1 and
Apple M2. Later commits on that branch change only documents unless its pull request says otherwise.

| Command             | Result                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm check`        | Passed. Covers formatting, lint, types with both compilers, tests, the executable guide, both workloads and a packed installation of all eight packages. |
| `pnpm check:compat` | Passed 4,909 tests across Node.js, Chromium and Workers, and 1,569 each on Bun 1.5.0 and Deno 2.9.9. CI repeats it on Node.js 24.24.0, the minimum.      |
| `pnpm check:models` | Passed all 102 configurations. Every one that breaks a rule gives the expected counterexample.                                                           |
| `pnpm check:stress` | Passed all 18 workloads at or above their minimum sizes with their default seeds. At most 4 objects remained after quiescence, against a limit of 32.    |
| Release preview     | Versioned a disposable clone, repeated `pnpm check` there and dry-ran the upload of all eight archives. Nothing was published.                           |

**Models.** The nine larger explorations pass too. Each protocol's [README](../models/README.md) gives its bounds,
counterexamples, progress assumptions and the tests that hold the implementation to the same properties. The large pool
configurations had grown too slow to finish, so they now check safety with interchangeable callers and slots. Progress is
checked at the smaller bounds.

**Stress.** The [stress guide](../fixtures/stress/README.md) lists sizes, seeds, conservation checks and progress
assumptions, and explains how to replay a failure.

**Performance.** The five Phase 4 scenarios take 0–3% more time than before Phase 5 and allocate at most 6% more, below
every trigger. The [exit measurements](../fixtures/bench/sync-baseline.md#phase-5-exit-measurements) also compare each
established synchronization path with the revision that introduced it. That found slowdowns of up to 40%. Three of the seven worst rows are cleared and four reduced. The pool's are unchanged.
The [remaining ones](../fixtures/bench/sync-baseline.md#remaining-regressions), up to 13% or 0.1 µs, pay for behavior that
the first versions lacked.

**Release.** The rehearsal produces cancellation, core, execution, policies, schedule and time 0.2.0, whose notes state the
ES2024 baseline, and the first releases of sync and neverthrow at 0.1.0. It found that neverthrow would have been released
as 0.0.0. The [roadmap](roadmap.md) carries dynamic barrier membership, active-key limits, multi-key acquisition and
per-key configuration. Installation from the registry and production workloads remain unverified.
