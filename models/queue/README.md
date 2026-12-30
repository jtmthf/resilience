# FIFO queue

[`Fifo.tla`](Fifo.tla) models an unbounded queue that hands items from producers to consumers. It extends the handoff in the [automatic-reset signal](../signal/README.md) with items that have an identity and an order, and never coalesce.

A dequeue moves through `idle → joining → waiting → fulfilled → idle`, or from `waiting` to `refused` if closure ends it. While joining, it subscribes to its interruption sources. That reads the caller's clock, which can use the queue. The consumer owns the item once its promise fulfills, even before it resumes.

Every enqueued item is buffered first. One loop then moves items to waiting consumers. Before each transfer it checks whether the oldest consumer's deadline is overdue, which can run abort listeners that use the same queue. Each iteration is therefore its own action. Calls made by those listeners leave their deliveries to the loop in progress, so it never nests. Between iterations the model also allows calls that no listener makes, so it covers more interleavings than the implementation has.

A queue moves from `open` to `closed` or `disposed`, or from `closed` to `disposed` while items are left. Closing refuses new items. Once the buffer is empty, the loop ends the remaining waits together, after it has applied interruptions that came first. Disposal removes every buffered item in one step. Discard handling then receives them one by one, after the waits have ended.

## Transitions

[Queue](../../packages/admission/src/queue.ts) implements every transition.

| Action      | Implementation behavior                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| `Enqueue`   | `enqueue()` or `tryEnqueue()` buffers a value and starts the loop, unless it is running                                  |
| `Dequeue`   | `dequeue()` takes a buffered value if nobody waits, or starts to subscribe. `tryDequeue()` takes or does nothing         |
| `Join`      | `dequeue()` queues its consumer and starts the loop, because a value or closure can have arrived while it subscribed     |
| `Resume`    | The caller's continuation runs in a later microtask                                                                      |
| `Expire`    | A deadline passes before its timer fires                                                                                 |
| `Interrupt` | A signal, cancellation or deadline ends a wait, or a dequeue that has yet to join. So does `return()` on an iterator     |
| `Close`     | `close()` refuses new values and starts the loop                                                                         |
| `Dispose`   | `dispose()` also takes every buffered value out                                                                          |
| `Handle`    | `onDiscard` receives one value                                                                                           |
| `Deliver`   | One turn of the loop. It drops an overdue consumer, serves the oldest one, ends the waits on an exhausted queue or stops |

The model leaves out interruption reasons, calls rejected before they start and failures of discard handling, because none of them change the queue. Whether an exhausted wait rejects or ends a loop does not change it either. A clock that fails when the loop checks a deadline rejects that wait, so it counts as an interruption. Snapshots and events only read the state. An observer runs between actions and can call the queue as an abort listener does.

`dispose()` ends the waits itself rather than through the loop, because one already in progress would only end them after the values were handled. Both apply overdue deadlines first. A deadline that passes while the others are checked counts as later than the closure.

## Properties

The [property test](../../packages/admission/tests/queue.property.portable.test.ts) runs random operations against the queue and a plain restatement of these rules, including nested calls. The [queue tests](../../packages/admission/tests/queue.portable.test.ts) replay the counterexamples below.

| Property             | Meaning                                                                                              | Test                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `Conservation`       | Every accepted item is buffered, was handed over or was discarded, exactly once                      | `keeps a value it was given before the interruption…`              |
| `ItemOrder`          | Items leave in the order they were accepted, also when discarded                                     | `returns values in the order they were enqueued…`                  |
| `NoStrandedConsumer` | Outside the loop, nobody waits while an item is buffered or the queue is closed                      | `does not strand a consumer whose clock enqueues a value…`         |
| `InterruptionWins`   | A consumer whose deadline passed before the transfer or closure sees that, even if its timer is late | `never receives a value after its deadline…`                       |
| `ArrivalOrder`       | A consumer is served only once everyone ahead has left                                               | `serves waiting consumers…`, `cannot take a value from consumers…` |
| `Progress`           | While items are buffered, every wait ends                                                            | Follows from `ArrivalOrder` in the property test                   |
| `IntakeEnds`         | A closed queue accepts nothing                                                                       | `refuses new values and lets consumers finish…`                    |
| `Exhaustion`         | Closure ends a wait only once no item is left                                                        | `serves a buffered value before it ends the other waits…`          |
| `HandledAfterCommit` | Discard handling sees a disposed queue without items or waits                                        | `runs after the queue was disposed and its waits ended…`           |
| `Completion`         | Closure ends every wait, and every discarded item is handled                                         | `does not strand a consumer whose clock calls…`                    |

The [closing](../../packages/admission/tests/closing.portable.test.ts), [disposal](../../packages/admission/tests/disposal.portable.test.ts) and [iteration](../../packages/admission/tests/iteration.portable.test.ts) tests cover the last four.

`Progress` and `Completion` assume that the host keeps running microtasks and that abort listeners and discard handling return.

## Explored bounds

Consumers dequeue again after they finish, so waits face endless competition. Every reachable state is checked within these bounds.

| Configuration                      | Consumers | Items | Distinct states | Depth |
| ---------------------------------- | --------: | ----: | --------------: | ----: |
| [`Fifo.cfg`](Fifo.cfg)             |         3 |     3 |          12,598 |    20 |
| [`Fifo.large.cfg`](Fifo.large.cfg) |         4 |     5 |         335,212 |    29 |

The large configuration uses several workers, so TLC can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                                                                      | Broken rule                                              | Violated property                  |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------- |
| [`lose-item`](Fifo.lose-item.cfg)                                                                  | Keep the item when the chosen consumer has ended         | `Conservation`                     |
| [`keep-item`](Fifo.keep-item.cfg)                                                                  | Remove an item as it is transferred                      | `Conservation`                     |
| [`restore-item`](Fifo.restore-item.cfg)                                                            | Ignore interruption after fulfillment                    | `Conservation`                     |
| [`newest-item`](Fifo.newest-item.cfg)                                                              | Serve the oldest item                                    | `ItemOrder`                        |
| [`strand-next`](Fifo.strand-next.cfg), [`strand-next-served`](Fifo.strand-next-served.cfg)         | Offer the item to the next consumer                      | `NoStrandedConsumer`, `Progress`   |
| [`join-quietly`](Fifo.join-quietly.cfg)                                                            | Start the loop after joining                             | `NoStrandedConsumer`               |
| [`ignore-overdue`](Fifo.ignore-overdue.cfg)                                                        | Check the oldest consumer's deadline before the transfer | `InterruptionWins`                 |
| [`newest-consumer`](Fifo.newest-consumer.cfg)                                                      | Serve the oldest consumer                                | `ArrivalOrder`                     |
| [`barge`](Fifo.barge.cfg)                                                                          | Refuse an immediate dequeue while others wait            | `ArrivalOrder`                     |
| [`accept-closed`](Fifo.accept-closed.cfg)                                                          | Refuse items once closed                                 | `IntakeEnds`                       |
| [`refuse-buffered`](Fifo.refuse-buffered.cfg)                                                      | Deliver buffered items before ending waits               | `Exhaustion`                       |
| [`close-quietly`](Fifo.close-quietly.cfg), [`close-quietly-served`](Fifo.close-quietly-served.cfg) | End the waits on an empty queue when it closes           | `NoStrandedConsumer`, `Completion` |
| [`refuse-overdue`](Fifo.refuse-overdue.cfg)                                                        | Apply passed deadlines before ending waits               | `InterruptionWins`                 |
| [`lose-discards`](Fifo.lose-discards.cfg)                                                          | Keep disposed items for discard handling                 | `Conservation`                     |
| [`keep-discards`](Fifo.keep-discards.cfg)                                                          | Remove disposed items from the buffer                    | `Conservation`                     |
| [`handle-twice`](Fifo.handle-twice.cfg)                                                            | Handle each discarded item once                          | `Conservation`                     |
| [`handle-early`](Fifo.handle-early.cfg)                                                            | End the waits before discard handling runs               | `HandledAfterCommit`               |
