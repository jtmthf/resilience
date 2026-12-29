# Resource pool

[`Pool.tla`](Pool.tla) covers how a pool creates, lends, takes back and destroys resources while callers wait,
leave and close it. Each action is one synchronous turn. Slots are interchangeable, and a caller arrives once.

Run `pnpm check:models models/pool/Pool.cfg` from the workspace root.

## Bounds

| Configuration     | Callers | Slots | Distinct states | Result |
| ----------------- | ------: | ----: | --------------: | ------ |
| `Pool.cfg`        |       3 |     2 |           3,131 | pass   |
| `Pool.sizing.cfg` |       3 |     2 |          13,990 | pass   |
| `Pool.large.cfg`  |       4 |     3 |          80,080 | pass   |

`Pool.large.cfg` takes over a minute and runs only when named. `Served` and `Quiescent` assume that lifecycle
work settles, owners return and the microtasks of reservations run. The model leaves out failed destruction,
which keeps its slot forever, and does not check which idle resource is lent first.

`Pool.sizing.cfg` adds changes of capacity from zero through two, a warmup creation and
expiry of any idle resource. It checks safety only because capacity could stay zero forever.
`Resize` trims idle excess before callbacks run and preserves reservations. `Offer` retires
excess results and returns, counting pending destructions toward the reduction. `Displace`
keeps outstanding creations assigned in arrival order. `Supply` then checks for spare creations.
The [sizing tests](../../packages/sync/tests/resource-pool-sizing.portable.test.ts) cover
the timer, reentrant cleanup and failed destruction beyond this model.

## Transitions

The [implementation](../../packages/sync/src/resource-pool.ts) follows these actions. The
[property test](../../packages/sync/tests/resource-pool.property.portable.test.ts) replays random sequences of
them against a second copy of the rules and compares every snapshot, factory call, signal and outcome.
The table names further [acquisition tests](../../packages/sync/tests/resource-pool-acquisition.portable.test.ts).

| Action      | Implementation                                | Tests                                                                           |
| ----------- | --------------------------------------------- | ------------------------------------------------------------------------------- |
| `Arrive`    | `#take`, then `#enqueue` if nothing is idle   | reuses the most recently returned resource first                                |
| `Supply`    | `#supply`, for a spare creation or a new one  | never starts more creations than callers need or the maximum allows             |
| `Created`   | `#created`                                    | serves callers in arrival order from whichever resource is ready first          |
| `Failed`    | `#failed`                                     | hands the creation of a caller served early to the next one, with its failure   |
| `Offer`     | `#offer`                                      | stores a resource that nobody needs any more                                    |
| `Interrupt` | `#withdraw`                                   | passes a reserved resource on when its caller is interrupted before the handoff |
| `Fulfill`   | `#fulfill`, a microtask after the reservation | leaves the lease with its owner when the interruption follows the handoff       |
| `Return`    | `#restore`                                    | counts each slot once from creation through destruction                         |
| `Destroyed` | The end of `#destroyOne`                      | runs no listener or factory inside the release that frees a slot                |
| `Close`     | `close`                                       | rejects waiting and future callers and destroys what nobody owns                |

When a new resource goes to an earlier caller than the one its creation was for, the model makes the earlier
caller's creation spare and `Supply` assigns it to the later one. `#created` swaps them directly.
`AssignedFirst` justifies keeping callers with and without a creation in two queues. A late deadline is an
`Interrupt` that `#supply` applies before calling the factory, `#failed` before rejecting the caller and `#fulfill`
before handing over the lease.

## Counterexamples

Each of these breaks one rule, and the check fails if TLC finds no violation.

| Configuration              | Broken rule                                                      | Violates           |
| -------------------------- | ---------------------------------------------------------------- | ------------------ |
| `Pool.assign-last.cfg`     | A free slot starts a creation for the newest caller              | `AssignedFirst`    |
| `Pool.early.cfg`           | A callback's explicit release returns the resource it still uses | `Exclusive`        |
| `Pool.forget-creation.cfg` | A slot is free once the caller of its creation is interrupted    | `Accounting`       |
| `Pool.free.cfg`            | A slot is free before its resource is destroyed                  | `Accounting`       |
| `Pool.newest-first.cfg`    | A resource goes to the newest caller                             | `ArrivalOrder`     |
| `Pool.revoke-owner.cfg`    | An interruption takes the resource from its owner                | `OwnershipKept`    |
| `Pool.strand-grant.cfg`    | An interrupted reservation goes to idle storage past a waiter    | `NoStrandedCaller` |
| `Pool.strand-slot.cfg`     | An interrupted creation fails without serving those behind it    | `Served`           |
