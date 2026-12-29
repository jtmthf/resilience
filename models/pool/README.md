# Resource pool

[`Pool.tla`](Pool.tla) covers how a pool creates, lends, takes back and destroys resources while callers wait,
leave and close it. Each action is one synchronous turn. Slots are interchangeable, and a caller arrives once.

Run `pnpm check:models models/pool/Pool.cfg` from the workspace root.

## Bounds

| Configuration    | Callers | Slots | Distinct states | Result |
| ---------------- | ------: | ----: | --------------: | ------ |
| `Pool.cfg`       |       3 |     2 |           3,131 | pass   |
| `Pool.large.cfg` |       4 |     3 |          80,080 | pass   |

`Pool.large.cfg` takes over a minute and runs only when named. `Served` and `Quiescent` assume that lifecycle
work settles, owners return and the microtasks of reservations run. The model leaves out failed destruction,
which keeps its slot forever, and does not check which idle resource is lent first.

## Transitions

The [implementation](../../packages/sync/src/resource-pool.ts) follows these actions. The
[property test](../../packages/sync/tests/resource-pool.property.portable.test.ts) replays random sequences of
them against a second copy of the rules and compares every snapshot, factory call, signal and outcome.
The [acquisition tests](../../packages/sync/tests/resource-pool-acquisition.portable.test.ts) name each case.

| Action      | Implementation                                                 |
| ----------- | -------------------------------------------------------------- |
| `Arrive`    | `#take`, then `#enqueue` if nothing is idle                    |
| `Supply`    | `#supply`, which assigns a spare creation or calls the factory |
| `Created`   | `#created`                                                     |
| `Failed`    | `#failed`                                                      |
| `Offer`     | `#offer`                                                       |
| `Interrupt` | `#withdraw`                                                    |
| `Fulfill`   | `#fulfill`, one microtask after the reservation                |
| `Return`    | `#restore`                                                     |
| `Destroyed` | The end of `#retire`                                           |
| `Close`     | `close`                                                        |

When a new resource goes to an earlier caller than the one its creation was for, the model makes the earlier
caller's creation spare and `Supply` assigns it to the later one. `#created` swaps them directly.
`AssignedFirst` justifies keeping callers with and without a creation in two queues.

## Counterexamples

Each of these breaks one rule, and the check fails if TLC finds no violation.

| Configuration              | Broken rule                                                      | Violates           |
| -------------------------- | ---------------------------------------------------------------- | ------------------ |
| `Pool.early.cfg`           | A callback's explicit release returns the resource it still uses | `Exclusive`        |
| `Pool.free.cfg`            | A slot is free before its resource is destroyed                  | `Accounting`       |
| `Pool.forget-creation.cfg` | A slot is free once the caller of its creation is interrupted    | `Accounting`       |
| `Pool.strand-grant.cfg`    | An interrupted reservation goes to idle storage past a waiter    | `NoStrandedCaller` |
| `Pool.strand-slot.cfg`     | An interrupted creation fails without serving those behind it    | `Served`           |
