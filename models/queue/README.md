# FIFO queue

[`Fifo.tla`](Fifo.tla) models an unbounded queue that hands items from producers to consumers. It extends the handoff in the [automatic-reset signal](../signal/README.md) with items that have an identity and an order, and never coalesce.

A dequeue moves through `idle → joining → waiting → fulfilled → idle`. While joining, it subscribes to its interruption sources. That reads the caller's clock, which can use the queue. The consumer owns the item once its promise fulfills, even before it resumes.

Every enqueued item is buffered first. One loop then moves items to waiting consumers. Before each transfer it checks whether the oldest consumer's deadline is overdue, which can run abort listeners that use the same queue. Each iteration is therefore its own action. Calls made by those listeners leave their deliveries to the loop in progress, so it never nests. Between iterations the model also allows calls that no listener makes, so it covers more interleavings than the implementation has.

## Transitions

[Queue](../../packages/admission/src/queue.ts) implements every transition.

| Action      | Implementation behavior                                                                                          |
| ----------- | ---------------------------------------------------------------------------------------------------------------- |
| `Enqueue`   | `enqueue()` or `tryEnqueue()` buffers a value and starts the loop, unless it is running                          |
| `Dequeue`   | `dequeue()` takes a buffered value if nobody waits, or starts to subscribe. `tryDequeue()` takes or does nothing |
| `Join`      | `dequeue()` queues its consumer and starts the loop, because a value can have arrived while it subscribed        |
| `Resume`    | The caller's continuation runs in a later microtask                                                              |
| `Expire`    | A deadline passes before its timer fires                                                                         |
| `Interrupt` | A signal, cancellation or deadline ends a wait, or a dequeue that has yet to join                                |
| `Deliver`   | One turn of the loop. It drops an overdue consumer, serves the oldest one or stops                               |

The model leaves out interruption reasons and calls rejected before they start, because neither changes the queue. A clock that fails when the loop checks a deadline rejects that wait, so it counts as an interruption. Snapshots and events only read the state. An observer runs between actions and can call the queue as an abort listener does.

## Properties

The [property test](../../packages/admission/tests/queue.property.portable.test.ts) runs random operations against the queue and a plain restatement of these rules, including nested calls. The [queue tests](../../packages/admission/tests/queue.portable.test.ts) replay the counterexamples below.

| Property             | Meaning                                                                                      | Test                                                               |
| -------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `Conservation`       | Every accepted item is either buffered or was handed over, exactly once                      | `keeps a value it was given before the interruption…`              |
| `ItemOrder`          | Items leave in the order they were accepted                                                  | `returns values in the order they were enqueued…`                  |
| `NoStrandedConsumer` | Outside the loop, nobody waits while an item is buffered                                     | `does not strand a consumer whose clock enqueues a value…`         |
| `InterruptionWins`   | A consumer whose deadline passed before the transfer gets nothing, even if its timer is late | `never receives a value after its deadline…`                       |
| `ArrivalOrder`       | A consumer is served only once everyone ahead has left                                       | `serves waiting consumers…`, `cannot take a value from consumers…` |
| `Progress`           | While items are buffered, every wait ends                                                    | Follows from `ArrivalOrder` in the property test                   |

`Progress` assumes that the host keeps running microtasks and that abort listeners return.

## Explored bounds

Consumers dequeue again after they finish, so waits face endless competition. Every reachable state is checked within these bounds.

| Configuration                      | Consumers | Items | Distinct states | Depth |
| ---------------------------------- | --------: | ----: | --------------: | ----: |
| [`Fifo.cfg`](Fifo.cfg)             |         3 |     3 |           3,088 |    20 |
| [`Fifo.large.cfg`](Fifo.large.cfg) |         4 |     5 |          72,512 |    29 |

The large configuration uses several workers, so TLC can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                                                              | Broken rule                                              | Violated property                |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------- | -------------------------------- |
| [`lose-item`](Fifo.lose-item.cfg)                                                          | Keep the item when the chosen consumer has ended         | `Conservation`                   |
| [`keep-item`](Fifo.keep-item.cfg)                                                          | Remove an item as it is transferred                      | `Conservation`                   |
| [`restore-item`](Fifo.restore-item.cfg)                                                    | Ignore interruption after fulfillment                    | `Conservation`                   |
| [`newest-item`](Fifo.newest-item.cfg)                                                      | Serve the oldest item                                    | `ItemOrder`                      |
| [`strand-next`](Fifo.strand-next.cfg), [`strand-next-served`](Fifo.strand-next-served.cfg) | Offer the item to the next consumer                      | `NoStrandedConsumer`, `Progress` |
| [`join-quietly`](Fifo.join-quietly.cfg)                                                    | Start the loop after joining                             | `NoStrandedConsumer`             |
| [`ignore-overdue`](Fifo.ignore-overdue.cfg)                                                | Check the oldest consumer's deadline before the transfer | `InterruptionWins`               |
| [`newest-consumer`](Fifo.newest-consumer.cfg)                                              | Serve the oldest consumer                                | `ArrivalOrder`                   |
| [`barge`](Fifo.barge.cfg)                                                                  | Refuse an immediate dequeue while others wait            | `ArrivalOrder`                   |
