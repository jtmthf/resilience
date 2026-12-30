# Resource pool

[`Pool.tla`](Pool.tla) covers how a pool creates, checks, lends, takes back and destroys resources while callers wait,
leave, reconcile quarantined slots and close it. `Validates` says whether recycled resources are checked. Each action is
one synchronous turn. Slots are interchangeable, and a caller arrives once.

Run `pnpm check:models models/pool/Pool.cfg` from the workspace root.

## Bounds

| Configuration              | Callers | Slots | Distinct states | Result |
| -------------------------- | ------: | ----: | --------------: | ------ |
| `Pool.cfg`                 |       3 |     2 |          13,836 | pass   |
| `Pool.large.cfg`           |       4 |     3 |           9,486 | pass   |
| `Pool.sizing.cfg`          |       3 |     2 |          89,941 | pass   |
| `Pool.validate-sizing.cfg` |       3 |     2 |         149,886 | pass   |
| `Pool.validate.cfg`        |       3 |     2 |          25,292 | pass   |
| `Pool.validate.large.cfg`  |       4 |     3 |          22,745 | pass   |

The large configurations run only when named. They check safety alone and treat callers and slots as interchangeable,
so they count each group of equivalent states once. The others also check progress and count every state.
`Served` and `Quiescent` assume that lifecycle work settles, owners return, quarantined slots are reconciled,
overdue deadlines are noticed and the microtasks of reservations and pending supply run. The model does not check
which idle resource is lent first, and models explicit `Reconcile` as an external action because independent
destruction happens outside the pool.

`Pool.sizing.cfg`, and `Pool.validate-sizing.cfg` with checks, add changes of capacity from zero through two, a warmup creation and
expiry of any idle resource. They check safety only because capacity could stay zero forever.
`Resize` trims idle excess before callbacks run and preserves reservations. `Offer` retires
excess returns, counting pending destructions toward the reduction. `Discard` retires an excess or unhealthy
result and keeps the remaining supplies assigned in arrival order.
A failed destruction quarantines its slot while open (`DestroyFailed`) and trims excess idle resources so
`NoIdleExcess` still holds. `Reconcile` frees one quarantined slot without touching its resource and runs `Supply`;
`Close` clears quarantine at once, dropping previously quarantined slots from `live` (`size`).
`FailedNotLent` checks that unconfirmed failures stay quarantined while open, `ClosedNotQuarantined` that no slot
stays quarantined once closed, and `QuarantineKept` that a quarantined slot leaves quarantine only by closure or by
a confirmation that removes its failure identity and leaves it free for a new creation.
The [sizing tests](../../packages/sync/tests/resource-pool-sizing.portable.test.ts) cover
the timer and reentrant cleanup, and the [quarantine](../../packages/sync/tests/resource-pool-quarantine.portable.test.ts)
and [close](../../packages/sync/tests/resource-pool-close.portable.test.ts) tests cover diagnostics and close waits.

## Transitions

The [implementation](../../packages/sync/src/resource-pool.ts) follows these actions. The
[property test](../../packages/sync/tests/resource-pool.property.portable.test.ts) replays random sequences of
them against a second copy of the rules and compares every snapshot, factory call, signal and outcome.
The table names further [acquisition](../../packages/sync/tests/resource-pool-acquisition.portable.test.ts) and
[validation](../../packages/sync/tests/resource-pool-validation.portable.test.ts) tests.

| Action          | Implementation                                                                         | Tests                                                                               |
| --------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `Arrive`        | `#take`, then `#enqueue` if nothing is idle                                            | reuses the most recently returned resource first                                    |
| `PassDeadline`  | `lateScope` expires while its timer is late                                            | keeps a spare creation for the next caller when the first deadline has passed       |
| `Supply`        | `supplyFirst` in `demand.ts` and `#supply`, for a check, a spare creation or a new one | never starts more creations than callers need or the maximum allows                 |
| `PumpSupply`    | A later microtask runs `#supply`                                                       | keeps a spare creation for the next caller when the first deadline has passed       |
| `Created`       | `#settle`, then `#created`                                                             | keeps a settled creation counted while its overdue recipient leaves                 |
| `Healthy`       | `#check`, `#settle`, then `#ready`                                                     | counts the slot and lends nothing until the check passes                            |
| `Unhealthy`     | `#check`, `#settle`, then `#discard`                                                   | keeps a settled check counted while its overdue recipient leaves                    |
| `Failed`        | `#settle`, then `#failed`                                                              | hands the creation of a caller served early to the next one, with its failure       |
| `Offer`         | `#offer`                                                                               | stores a resource that nobody needs any more                                        |
| `Interrupt`     | `#withdraw`                                                                            | passes a reserved resource on when its caller is interrupted before the handoff     |
| `Fulfill`       | `#fulfill`, a microtask after the reservation                                          | leaves the lease with its owner when the interruption follows the handoff           |
| `Recycle`       | `#restore`, then `#check` or `#offer`                                                  | checks a returned resource before the next caller gets it, without delaying release |
| `Return`        | `#restore`                                                                             | counts each slot once from creation through destruction                             |
| `Destroyed`     | `Destruction.run` and `#settled` on success                                            | runs no listener or factory inside the release that frees a slot                    |
| `DestroyFailed` | `#settled` on failure                                                                  | quarantines failed slots, reduces usable capacity and identifies each failure       |
| `Reconcile`     | `reconcile` and `Quarantine.remove`                                                    | restores each quarantined slot only once on explicit reconciliation                 |
| `Close`         | `#beginClose` and `endDemand`                                                          | rejects waiting and future callers and destroys what nobody owns                    |

A check runs a microtask after `Supply` or `Recycle` starts it, and is skipped if the pool closes first. The model
leaves out both, because the slot stays occupied and the resource is destroyed either way.

When a new or healthy resource goes to an earlier caller than the one it was meant for, the later one takes over
what the earlier one was expecting (`TakeOver`). When a candidate is unhealthy, its caller takes over from the
newest caller with a supply, who waits for another. `CatchUpSettled` first removes an overdue recipient without
aborting the settled work or transferring another caller's outstanding work. Production catches up while the
settled work's lifecycle counter still occupies its slot, so a listener cannot start work in it. A listener that
uses the pool during the catch-up is beyond this model, and the acquisition tests cover it. `AssignedFirst`
justifies keeping callers with and without a supply, which is a creation or a check, in two queues. Nobody
expects a supply whose caller was interrupted, because it might never settle, but a resource it ends with still
goes to the oldest caller.

A late deadline is an `Interrupt` that `#supply` applies before assigning spare work or calling the factory, `#failed`
before rejecting the caller and `#fulfill` before handing over the lease. `PassDeadline` allows expiry before or after
a legal assignment; `overdueCreationCapture` records only a later direct assignment or takeover to an already-overdue
caller. `Notice` assumes that a late timer eventually fires. `PumpSupply` is a separate fair action for the supply pass
left by an offer or validated return, which keeps listeners and factories out of the release. `NoStrandedCaller`
permits the transient state only while that pump is pending.

## Counterexamples

Each of these breaks one rule, and the check fails if TLC finds no violation.

| Configuration                     | Broken rule                                                        | Violates               |
| --------------------------------- | ------------------------------------------------------------------ | ---------------------- |
| `Pool.assign-last.cfg`            | A free slot starts a creation for the newest caller                | `AssignedFirst`        |
| `Pool.early.cfg`                  | A callback's explicit release returns the resource it still uses   | `Exclusive`            |
| `Pool.forget-creation.cfg`        | A slot is free once the caller of its creation is interrupted      | `Accounting`           |
| `Pool.free.cfg`                   | A slot is free before its resource is destroyed                    | `Accounting`           |
| `Pool.close-keeps-quarantine.cfg` | Closure keeps quarantined slots                                    | `ClosedNotQuarantined` |
| `Pool.reconcile-twice.cfg`        | A slot not in quarantine can be reconciled again                   | `Accounting`           |
| `Pool.reconcile-unrelated.cfg`    | Reconciliation keeps the unconfirmed resource idle                 | `QuarantineKept`       |
| `Pool.replace-quarantined.cfg`    | A failed destruction frees its slot before confirmation            | `FailedNotLent`        |
| `Pool.retry-destruction.cfg`      | A failed destruction retries cleanup automatically                 | `FailedNotLent`        |
| `Pool.keep-order.cfg`             | The caller of an unhealthy candidate takes over nothing            | `AssignedFirst`        |
| `Pool.lend-candidate.cfg`         | A candidate is lent once the caller it was for is interrupted      | `OnlyTrusted`          |
| `Pool.newest-first.cfg`           | A resource goes to the newest caller                               | `ArrivalOrder`         |
| `Pool.revoke-owner.cfg`           | An interruption takes the resource from its owner                  | `OwnershipKept`        |
| `Pool.spare-overdue.cfg`          | A spare creation is assigned before noticing the caller's deadline | `NoOverdueCreation`    |
| `Pool.takeover-overdue.cfg`       | Settled work transfers a creation to an overdue recipient          | `NoOverdueCreation`    |
| `Pool.strand-grant.cfg`           | An interrupted reservation goes to idle storage past a waiter      | `NoStrandedCaller`     |
| `Pool.strand-unhealthy.cfg`       | An unhealthy candidate leaves its caller without another supply    | `NoStrandedCaller`     |
| `Pool.strand-slot.cfg`            | An interrupted creation fails without serving those behind it      | `Served`               |
