# Semaphore

[`Permit.tla`](Permit.tla) models a first-in, first-out semaphore from request to disposal, with weights, resizing and closure. It extends the trial in [#140](https://github.com/jtmthf/resilience/issues/140).

A request moves through `idle → waiting → reserved → fulfilled → holding → released`. Interruption or closure can revoke a reservation until the acquisition promise fulfills. After that the caller owns the permit, even before it resumes.

## Transitions

[Semaphore and Permit](../../packages/sync/src/semaphore.ts) implement immediate unit acquisitions,
release, disposal and closure. The [portable tests](../../packages/sync/tests/semaphore.portable.test.ts)
compare live owners with `inUse` and `available` after each random operation (`Conserved`, `NoOveradmission`).
They replay the five-state `release-twice` counterexample at capacity one. A releases, B acquires,
then A disposes before B resumes. The broken model reports zero used while B owns the permit.
The test requires a further acquisition to fail. Closing before resumption also preserves B
(`OwnershipKept`). Callback cleanup assumes the callback settles and microtasks run.

Immediate operations leave no waiters. Queue progress, reservations and interruption belong to
[#163](https://github.com/jtmthf/resilience/issues/163), weights and resizing to
[#164](https://github.com/jtmthf/resilience/issues/164).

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
| `Resize`     | `resize()` keeps every owner and reservation, even above the new capacity                               |
| `Close`      | `close()` rejects waiters and reclaims reservations. Owners keep their permits                          |

The model leaves out interruption reasons, argument validation and requests rejected before they start, because none of them changes capacity.

## Properties

These are the properties to test against the implementation with fast-check.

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

### The starved waiter

`Permit.barge-served.cfg` finds a loop in which a request for two units waits forever while requests for one unit keep taking capacity ahead of it. No capacity leaks, so only the liveness check reveals the consequence.

## Quint comparison

[`permit.qnt`](permit.qnt) is a frozen snapshot from the comparison in [ADR 0028](../../docs/adr/0028-model-synchronization-protocols-in-tla.md). Run it from a scratch directory, because it writes `_apalache-out` there. It needs Java 17 or later and downloads Apalache 0.62.4 to `~/.quint`.

```sh
pnpm dlx @informalsystems/quint@0.35.1 verify --backend tlc --main weighted \
  --invariants conserved noStrandedHead \
  --temporal noOveradmission,arrivalOrder,ownershipKept,resizeRevokesNothing,served \
  <workspace>/models/semaphore/permit.qnt
```

Use `--main unit` for the unit case. The modules `loseGrant`, `releaseTwice`, `strandNext`, `revokeOwner`, `resizeRevokes` and `barge` break the same rules.
