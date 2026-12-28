# Semaphore

[`Permit.tla`](Permit.tla) models a first-in, first-out semaphore from request to disposal, with weights, resizing and closure. It extends the trial in [#140](https://github.com/jtmthf/resilience/issues/140).

A request moves through `idle → waiting → reserved → fulfilled → holding → released`. Interruption or closure can revoke a reservation until the acquisition promise fulfills. After that the caller owns the permit, even before it resumes.

## Transitions

[Semaphore and Permit](../../packages/sync/src/semaphore.ts) implement every transition.
`Settle` runs in the same turn as the release, interruption or resize that calls for it. `Fulfill` runs in the next microtask, checks for interruption one last time
and transfers ownership. `run` starts its callback in that same turn, so nothing can interrupt it
between the check and the callback. [`Mutex`](../../packages/sync/src/mutex.ts) delegates to a semaphore
with a fixed capacity of one, which these bounds include, so `Conserved` and `NoOveradmission` give it
mutual exclusion and `Served` rules out starvation. The read-write lock has [its own properties](#read-write-lock).

| Action       | Implementation behavior                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| `Acquire`    | `acquire()` returns a fulfilled promise if the request fits and nobody is waiting, or queues            |
| `TryAcquire` | `tryAcquire()` returns a permit. Contention returns `undefined` and changes nothing                     |
| `Settle`     | Reserves capacity in arrival order after a release, interruption or resize                              |
| `Fulfill`    | The final interruption check passes and the promise fulfills                                            |
| `Resume`     | The caller's continuation runs in a later microtask                                                     |
| `Interrupt`  | A signal, cancellation or deadline ends a pending request. A deadline noticed at the final check counts |
| `Release`    | The first `release()`. Later calls return false and change nothing, so the model omits them             |
| `Dispose`    | The permit's scope ends, releasing it if the caller has not                                             |
| `Resize`     | `resize()` keeps every owner and reservation, even above the new capacity. No effect once closed        |
| `Close`      | `close()` rejects waiters and reclaims reservations. Owners keep their permits                          |

The model leaves out interruption reasons, argument validation and requests rejected before they start, because none of them changes capacity.

## Properties

The [property tests](../../packages/sync/tests/semaphore.property.portable.test.ts) replay random
requests, interruptions, releases, resizes and closure against a direct transcription of the rules,
with microtasks run between any two actions. One run uses unit weights at a fixed capacity, as in
#140. The other uses weights of 1–4 and capacities of 0–4. After every action they compare every
snapshot with the weight reserved and owned, which covers `Conserved`, `NoOveradmission`,
`OwnershipKept` and `ResizeRevokesNothing`, and check that the first waiter needs more than is
available, which covers `NoStrandedHead` and `NoIdlePermit`. The outcome of every request covers
`ArrivalOrder` and `Served`. A second property
runs callbacks whose arrival, duration and interruption are each delayed by a random number of
microtasks.

| Property               | Meaning                                                                   |
| ---------------------- | ------------------------------------------------------------------------- |
| `Conserved`            | Used capacity equals the weight reserved and owned                        |
| `NoIdlePermit`         | With unit weights, nobody waits while a permit is available               |
| `NoStrandedHead`       | With any weights, the first waiter needs more than the available capacity |
| `ArrivalOrder`         | A request gets capacity only once everyone ahead has left the queue       |
| `NoOveradmission`      | Only resizing can overcommit the semaphore                                |
| `OwnershipKept`        | Only release or disposal ends ownership                                   |
| `ResizeRevokesNothing` | Resizing leaves reservations and owners alone                             |
| `Served`               | Every wait ends in ownership or in interruption or closure                |

`Served` assumes that the host keeps running microtasks, every owner eventually releases, and no waiter stays at the head with a weight above the capacity forever. Without the last assumption, a semaphore paused at zero makes its callers wait forever.

## Explored bounds

Tasks request again after they finish, so waits face endless competition. Every reachable state is checked within these bounds.

| Configuration                                | Tasks | Capacities | Weights | Distinct states | Depth |
| -------------------------------------------- | ----: | ---------- | ------- | --------------: | ----: |
| [`Permit.cfg`](Permit.cfg)                   |     4 | 2          | 1       |             828 |    10 |
| [`Permit.weighted.cfg`](Permit.weighted.cfg) |     3 | 0–2        | 1–2     |           1,776 |     9 |
| [`Permit.large.cfg`](Permit.large.cfg)       |     4 | 0–3        | 1–3     |          73,812 |    11 |

The large configuration takes under 30 seconds on eight cores. It uses several workers, so TLC can report a slightly different depth. The original trial also passes, with the 190 states reported in #140.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                                                              | Broken rule                               | Violated property        |
| ------------------------------------------------------------------------------------------ | ----------------------------------------- | ------------------------ |
| [`lose-grant`](Permit.lose-grant.cfg), [`lose-grant-served`](Permit.lose-grant-served.cfg) | Return an interrupted grant               | `Conserved`, `Served`    |
| [`release-twice`](Permit.release-twice.cfg)                                                | Count only the first release              | `Conserved`              |
| [`strand-next`](Permit.strand-next.cfg)                                                    | Reconsider the queue when its head leaves | `NoStrandedHead`         |
| [`strand-growth`](Permit.strand-growth.cfg)                                                | Reconsider the queue when capacity grows  | `NoStrandedHead`         |
| [`skip-head`](Permit.skip-head.cfg)                                                        | Stop granting at a head that does not fit | `ArrivalOrder`           |
| [`revoke-owner`](Permit.revoke-owner.cfg)                                                  | Ignore interruption after fulfillment     | `OwnershipKept`          |
| [`resize-revokes`](Permit.resize-revokes.cfg)                                              | Keep reservations when capacity shrinks   | `ResizeRevokesNothing`   |
| [`barge`](Permit.barge.cfg), [`barge-served`](Permit.barge-served.cfg)                     | Make arrivals wait behind the queue       | `ArrivalOrder`, `Served` |

[`overcommit`](Permit.overcommit.cfg) breaks nothing. Its violation shows that the weighted case reaches overcommitment.

### The lost grant

`Permit.lose-grant.cfg` finds the race from #140 in six states. Task `c` is no longer waiting, yet its unit stays used.

| Step                     | a           | b          | c          | Used |
| ------------------------ | ----------- | ---------- | ---------- | ---: |
| Start with capacity 2    | `idle`      | `idle`     | `idle`     |    0 |
| `a` acquires             | `fulfilled` | `idle`     | `idle`     |    1 |
| `b` acquires immediately | `fulfilled` | `holding`  | `idle`     |    2 |
| `c` waits                | `fulfilled` | `holding`  | `waiting`  |    2 |
| `b` releases             | `fulfilled` | `released` | `reserved` |    2 |
| `c` is interrupted       | `fulfilled` | `released` | `idle`     |    2 |

### Regression tests

The [interruption tests](../../packages/sync/tests/semaphore-interruption.portable.test.ts) replay the
lost grant (`Permit.lose-grant.cfg`) and an interruption after fulfillment (`Permit.revoke-owner.cfg`)
with both a signal and a scope. The [semaphore tests](../../packages/sync/tests/semaphore.portable.test.ts)
replay the double release (`Permit.release-twice.cfg`) at capacity one. A releases, B acquires, then A
disposes before B resumes, and a further acquisition must fail. They also check that newcomers cannot
barge (`Permit.barge.cfg`).

The [weighted tests](../../packages/sync/tests/semaphore-weighted.portable.test.ts) replay a heavy head
that is interrupted (`Permit.strand-next.cfg`), growth that lets the head in (`Permit.strand-growth.cfg`),
growth that fits only the caller behind it (`Permit.skip-head.cfg`) and shrinking below a reservation
(`Permit.resize-revokes.cfg`).

### The starved waiter

`Permit.barge-served.cfg` finds a loop in which a request for two units waits forever while requests for one unit keep taking capacity ahead of it. No capacity leaks, so only the liveness check reveals the consequence.

## Read-write lock

[`ReadWrite.tla`](ReadWrite.tla) checks a read-write lock built on this semaphore. A read takes one unit
and a write takes them all, so the actions and fairness assumptions above stay the same. The module
restates the rules for the two modes.

[`ReadWriteLock`](../../packages/sync/src/read-write-lock.ts) delegates to a semaphore whose capacity is
the largest safe integer. The model has one unit per task. Neither runs out
of units for another reader, so only a writer makes a reader wait. The transitions are those in the table
above, except `Resize`, because the capacity is fixed. `read()`, `acquireRead()` and `tryAcquireRead()`
request one unit. `write()`, `acquireWrite()` and `tryAcquireWrite()` request them all.

| Property          | Meaning                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `Exclusion`       | A writer that has been admitted shares the lock with nobody                                |
| `ReadersBatched`  | A reader waits at the head only for a writer, so consecutive readers are admitted together |
| `WriterNotIdle`   | A writer waits at the head only while somebody else has the lock                           |
| `WriterNotPassed` | Nobody is admitted past a writer that keeps waiting                                        |
| `EveryoneServed`  | Every wait ends in ownership or in interruption or closure                                 |

`EveryoneServed` assumes that the host keeps running microtasks and every owner eventually releases.
It needs no assumption about capacity, because every request fits. An owner that waits for the lock again
breaks the second assumption. Each modeled task holds or requests one permit at a time, so the model
does not cover it, and the documentation lists it as unsupported.

The [property tests](../../packages/sync/tests/read-write-lock.property.portable.test.ts) replay random
requests in both modes, interruptions, releases and closure against a transcription of these rules that
counts no units, with microtasks run between any two actions. After every action they try to acquire
the lock in both modes, which covers `WriterNotPassed` for new arrivals. They also compare the modes of every
owner, which covers `Exclusion`, and the outcome of every request covers
the rest. A second property overlaps callbacks that fail or are interrupted and checks that no write
overlaps anything or is lost.

| Configuration                                | Tasks | Distinct states | Depth |
| -------------------------------------------- | ----: | --------------: | ----: |
| [`ReadWrite.cfg`](ReadWrite.cfg)             |     4 |           3,740 |    10 |
| [`ReadWrite.large.cfg`](ReadWrite.large.cfg) |     5 |          35,553 |    12 |

| Configuration                                                                | Broken rule                                       | Violated property                   |
| ---------------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------- |
| [`barge`](ReadWrite.barge.cfg), [`barge-served`](ReadWrite.barge-served.cfg) | Make new readers wait behind a queued writer      | `WriterNotPassed`, `EveryoneServed` |
| [`release-twice`](ReadWrite.release-twice.cfg)                               | Count only the first release                      | `Exclusion`                         |
| [`grant-one`](ReadWrite.grant-one.cfg)                                       | Admit every consecutive reader                    | `ReadersBatched`                    |
| [`strand-next`](ReadWrite.strand-next.cfg)                                   | Reconsider the queue when a waiting writer leaves | `ReadersBatched`                    |

[`shared`](ReadWrite.shared.cfg) breaks nothing. Its violation shows that readers do overlap.

`ReadWrite.barge.cfg` finds a reader that passes a writer in four states.

| Step                   | `a`         | `b`       | `c`         | Used |
| ---------------------- | ----------- | --------- | ----------- | ---: |
| Start with three units | `idle`      | `idle`    | `idle`      |    0 |
| `a` acquires to read   | `fulfilled` | `idle`    | `idle`      |    1 |
| `b` waits to write     | `fulfilled` | `waiting` | `idle`      |    1 |
| `c` acquires to read   | `fulfilled` | `waiting` | `fulfilled` |    2 |

`ReadWrite.barge-served.cfg` shows the consequence. Two readers take turns to leave and pass the writer
again, each before the other leaves, so the lock is never free and the writer starves.

The [lock tests](../../packages/sync/tests/read-write-lock.portable.test.ts) replay all four broken
rules, the lost grant and an interruption after fulfillment in both modes.

## Quint comparison

[`permit.qnt`](permit.qnt) is a frozen snapshot from the comparison in [ADR 0028](../../docs/adr/0028-model-synchronization-protocols-in-tla.md). Run it from a scratch directory, because it writes `_apalache-out` there. It needs Java 17 or later and downloads Apalache 0.62.4 to `~/.quint`.

```sh
pnpm dlx @informalsystems/quint@0.35.1 verify --backend tlc --main weighted \
  --invariants conserved noStrandedHead \
  --temporal noOveradmission,arrivalOrder,ownershipKept,resizeRevokesNothing,served \
  <workspace>/models/semaphore/permit.qnt
```

Use `--main unit` for the unit case. The modules `loseGrant`, `releaseTwice`, `strandNext`, `revokeOwner`, `resizeRevokes` and `barge` break the same rules.
