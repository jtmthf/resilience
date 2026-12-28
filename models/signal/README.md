# Automatic-reset signal

[`AutoReset.tla`](AutoReset.tla) models a signal whose indication wakes one waiter. It specializes the handoff in the [semaphore model](../semaphore/README.md). `set()` creates one unit and a waiter consumes it for good, so nothing releases it, and at most one unit is remembered.

A wait moves through `idle → waiting → fulfilled → idle`. It consumes the indication when its promise fulfills, even before the caller resumes.

A semaphore reserves capacity for a waiter until its promise fulfills. Here that interval is a `set()` call in progress. The call checks whether the oldest waiter's deadline is overdue, which can run abort listeners that use the same signal. Each iteration of the call is therefore its own action, and calls can nest. Between iterations the model also allows calls that no listener makes, so it covers more interleavings than the implementation has.

## Transitions

[AsyncSignal](../../packages/sync/src/async-signal.ts) implements every transition.

| Action      | Implementation behavior                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------- |
| `Wait`      | `wait()` consumes a remembered indication and returns a fulfilled promise, or queues                          |
| `Resume`    | The caller's continuation runs in a later microtask                                                           |
| `Expire`    | A deadline passes before its timer fires                                                                      |
| `Interrupt` | A signal, cancellation or deadline ends a pending wait                                                        |
| `Set`       | `set()` is called, possibly by an abort listener that another `set()` ran                                     |
| `Deliver`   | One turn of the loop in `set()`. It drops an overdue waiter, wakes the oldest one or remembers the indication |
| `Reset`     | `reset()` clears a remembered indication                                                                      |
| `Close`     | `close()` rejects waiters and discards the indication                                                         |

The model leaves out interruption reasons and waits rejected before they start, because neither consumes an indication. It also leaves out a clock that fails when `set()` checks a deadline, which makes `set()` throw without waking anyone.

## Properties

The [property test](../../packages/sync/tests/async-signal.property.portable.test.ts) runs random operations against the signal and a plain restatement of these rules, including nested sets. The [interruption](../../packages/sync/tests/interruption.portable.test.ts) and [ordering](../../packages/sync/tests/async-signal.portable.test.ts) tests replay the counterexamples below.

| Property           | Meaning                                                                                  | Test                                                               |
| ------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `NoLoss`           | An indication ends only by waking a waiter, coalescing, reset or closure                 | `remembers the indication when every waiter was interrupted`       |
| `NoDuplication`    | Only `set()` creates an indication, and each wake uses up exactly one                    | `cannot restore an indication consumed before/after the wait…`     |
| `NoStrandedWaiter` | Nobody waits while an indication is remembered                                           | `passes the indication on when the deadline of the oldest waiter…` |
| `InterruptionWins` | A wait whose deadline passed before commitment is never woken, even if its timer is late | The same test                                                      |
| `ArrivalOrder`     | A waiter is woken only once everyone ahead has left the queue                            | `wakes one waiter per set in arrival order`                        |
| `Served`           | If the signal keeps being set, every wait ends                                           | Follows from `ArrivalOrder` in the property test                   |

`Served` assumes that the host keeps running microtasks and that abort listeners return.

## Explored bounds

Tasks wait again after they finish, so waits face endless competition. Every reachable state is checked within these bounds.

| Configuration                                | Tasks | Nested `set()` calls | Distinct states | Depth |
| -------------------------------------------- | ----: | -------------------: | --------------: | ----: |
| [`AutoReset.cfg`](AutoReset.cfg)             |     3 |                    2 |             432 |    14 |
| [`AutoReset.large.cfg`](AutoReset.large.cfg) |     4 |                    3 |           4,288 |    18 |

The large configuration uses several workers, so TLC can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                                                                            | Broken rule                                          | Violated property        |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------ |
| [`lose-indication`](AutoReset.lose-indication.cfg)                                                       | Keep the indication when the chosen waiter has ended | `NoLoss`                 |
| [`strand-next`](AutoReset.strand-next.cfg)                                                               | Offer it to the next waiter before remembering it    | `NoStrandedWaiter`       |
| [`ignore-overdue`](AutoReset.ignore-overdue.cfg)                                                         | Check the oldest waiter's deadline before waking it  | `InterruptionWins`       |
| [`restore-consumed`](AutoReset.restore-consumed.cfg)                                                     | Ignore interruption after fulfillment                | `NoDuplication`          |
| [`keep-set`](AutoReset.keep-set.cfg)                                                                     | Clear the signal when a wait consumes it             | `NoDuplication`          |
| [`newest-first`](AutoReset.newest-first.cfg), [`newest-first-served`](AutoReset.newest-first-served.cfg) | Wake the oldest waiter                               | `ArrivalOrder`, `Served` |

### The stranded waiter

`AutoReset.strand-next.cfg` finds a waiter that sleeps beside a remembered indication in six states. A caller that only sets the signal when work arrives might never wake `b`.

| Step                          | `a`                | `b`       | Set calls | Remembered |
| ----------------------------- | ------------------ | --------- | --------: | ---------- |
| Start                         | `idle`             | `idle`    |         0 | no         |
| `a` waits                     | `waiting`          | `idle`    |         0 | no         |
| `a`'s deadline passes         | `waiting`, overdue | `idle`    |         0 | no         |
| `b` waits                     | `waiting`, overdue | `waiting` |         0 | no         |
| `set()` is called             | `waiting`, overdue | `waiting` |         1 | no         |
| `set()` finds `a` interrupted | `idle`             | `waiting` |         0 | yes        |
