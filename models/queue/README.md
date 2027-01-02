# FIFO queue

[`Fifo.tla`](Fifo.tla) models a queue that hands items from producers to consumers, with or without a capacity. It extends the handoff in the [automatic-reset signal](../signal/README.md) with items that have an identity and an order, and never coalesce. A queue without a buffer follows [`Rendezvous.tla`](#rendezvous) instead.

A dequeue moves through `idle → joining → waiting → fulfilled → idle`, or from `waiting` to `refused` if closure ends it. While joining, it subscribes to its interruption sources. That reads the caller's clock, which can use the queue. The consumer owns the item once its promise fulfills, even before it resumes.

An enqueue that finds no space moves through the same states. Its producer owns the item until the queue accepts it, which fulfills the promise in the same step. Producers wait in arrival order, so a light item stays behind a heavy one. A caller that would exceed the limit on waiting callers returns to `idle`. The limit is checked again on joining, because others can have joined while the caller subscribed.

Each module below checks one feature and leaves most others out. [`composition.property.portable.test.ts`](../../packages/admission/tests/composition.property.portable.test.ts) and the [stress workloads](../../fixtures/stress/README.md) check that their promises still hold together.

Every accepted item is buffered first. One loop then moves items to waiting consumers and accepts items from waiting producers as space returns. Before each step it checks whether the deadline of the caller it serves is overdue, which can run abort listeners that use the same queue. Each iteration is therefore its own action. Calls made by those listeners leave their deliveries to the loop in progress, so it never nests. Between iterations the model also allows calls that no listener makes, so it covers more interleavings than the implementation has.

A queue moves from `open` to `closed` or `disposed`, or from `closed` to `disposed` while items are left. Closing refuses new items and ends the waits of producers, who keep theirs. Once the buffer is empty, the loop ends the remaining waits together, after it has applied interruptions that came first. Disposal removes every buffered item in one step. Discard handling then receives them one by one, after the waits have ended.

## Transitions

[Queue](../../packages/admission/src/queue.ts) implements every transition. Producers go through its [intake](../../packages/admission/src/intake.ts) and consumers through its [outlet](../../packages/admission/src/outlet.ts). Both share an [exchange](../../packages/admission/src/exchange.ts), which holds the state and runs the loop.

| Action         | Implementation behavior                                                                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Enqueue`      | `enqueue()` or `tryEnqueue()` buffers a value that fits if no producer waits, and starts the loop, unless it is running                                                                                                                                       |
| `Offer`        | `enqueue()` finds no space and starts to subscribe                                                                                                                                                                                                            |
| `JoinProducer` | `enqueue()` queues its producer and starts the loop, or refuses it if the queue closed or too many wait                                                                                                                                                       |
| `Dequeue`      | `dequeue()` takes a buffered value if nobody waits, or starts to subscribe. `tryDequeue()` takes or does nothing                                                                                                                                              |
| `Join`         | `dequeue()` queues its consumer and starts the loop, because a value can have arrived while it subscribed. It refuses one consumer too many, or any if the queue is exhausted. In the model the loop ends that wait instead                                   |
| `Resume`       | The caller's continuation runs in a later microtask                                                                                                                                                                                                           |
| `Expire`       | A deadline passes before its timer fires                                                                                                                                                                                                                      |
| `Interrupt`    | A signal, cancellation or deadline ends a wait, or a dequeue that has yet to join. So does `return()` on an iterator. A producer that leaves starts the loop                                                                                                  |
| `Close`        | `close()` refuses new values, ends the waits of producers, and of consumers if no item is left, even during a delivery, and starts the loop. In the model the loop ends them, so a later interruption can still win. The property test checks that it doesn't |
| `Dispose`      | `dispose()` also takes every buffered value out                                                                                                                                                                                                               |
| `Handle`       | `onDiscard` receives one value                                                                                                                                                                                                                                |
| `Deliver`      | One turn of the loop. It drops an overdue caller, serves the oldest consumer, ends the waits as the last item of a closed queue leaves, accepts the item of the oldest producer or stops                                                                      |

The model leaves out interruption reasons, weights that could never fit, calls rejected before they start and failures of discard handling, because none of them change the queue. Whether an exhausted wait rejects or ends a loop does not change it either. A clock that fails when the loop checks a deadline rejects that wait, so it counts as an interruption. Snapshots and events only read the state. An observer runs between actions and can call the queue as an abort listener does.

`dispose()` ends the waits itself rather than leaving them to the loop, because one already in progress would only end them after the values were handled. So does `close()` for those that no item can reach, or an interruption that comes later in that delivery could win. Both first apply the overdue deadlines of everyone who waits, along with whatever their listeners do, because those deadlines passed before the closure. Nothing is delivered meanwhile. They tell observers of the closure only once the waits have ended. In the model, the loop ends the waits in turns of its own. A deadline that passes while the others are checked counts as later than the closure.

## Properties

The [property test](../../packages/admission/tests/queue.property.portable.test.ts) runs random operations against the queue and a plain restatement of these rules, including nested calls. The [queue](../../packages/admission/tests/queue.portable.test.ts) and [waiting](../../packages/admission/tests/waiting.portable.test.ts) tests replay the counterexamples below.

| Property             | Meaning                                                                                            | Test                                                                                |
| -------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `Conservation`       | Every accepted item is buffered, was handed over or was discarded, exactly once                    | `keeps a value it was given before the interruption…`                               |
| `ItemOrder`          | Items leave in the order they were accepted, also when discarded                                   | `returns values in the order they were enqueued…`                                   |
| `NoStrandedConsumer` | Outside the loop, nobody waits while an item is buffered or the queue is closed                    | `does not strand a consumer whose clock enqueues a value…`                          |
| `InterruptionWins`   | A caller whose deadline passed before the transfer or closure sees that, even if its timer is late | `never receives a value after its deadline…`                                        |
| `ArrivalOrder`       | A consumer is served only once everyone ahead has left                                             | `serves waiting consumers…`, `cannot take a value from consumers…`                  |
| `Progress`           | While items are buffered, every wait ends                                                          | Follows from `ArrivalOrder` in the property test                                    |
| `Bounded`            | Neither the buffer nor the number of waiting callers exceeds its limits                            | `queue gives each value one owner…` in the property test                            |
| `NoStrandedProducer` | Outside the loop, the first producer waits only while its item does not fit an open queue          | `is not stranded when space returns meanwhile`, `lets a lighter value behind it in` |
| `ProducerOrder`      | An item is accepted only once every producer ahead has left                                        | `is served in arrival order…`, `waits behind a heavier value…`                      |
| `ProducerOwnership`  | A waiting producer gives up its item exactly when the queue accepts it                             | `cannot take back a value…`, `never has its value accepted…`                        |
| `IntakeEnds`         | A closed queue accepts nothing                                                                     | `refuses new values and lets consumers finish…`                                     |
| `Exhaustion`         | Closure ends a wait only once no item is left                                                      | `serves a buffered value before it ends the other waits…`                           |
| `HandledAfterCommit` | Discard handling sees a disposed queue without items or waits                                      | `runs after the queue was disposed and its waits ended…`                            |
| `Completion`         | Closure ends every wait, and every discarded item is handled                                       | `ends each wait once when an abort listener closes…`                                |

The [closing](../../packages/admission/tests/closing.portable.test.ts), [disposal](../../packages/admission/tests/disposal.portable.test.ts) and [iteration](../../packages/admission/tests/iteration.portable.test.ts) tests cover the last four. The [waiting](../../packages/admission/tests/waiting.portable.test.ts) and [capacity](../../packages/admission/tests/capacity.portable.test.ts) tests cover producers and limits.

`Progress` and `Completion` assume that the host keeps running microtasks and that abort listeners and discard handling return.

## Explored bounds

Callers start again after they finish, so waits face endless competition. Every reachable state is checked within these bounds.

| Configuration                                      | Consumers | Producers | Items | Distinct states | Depth |
| -------------------------------------------------- | --------: | --------: | ----: | --------------: | ----: |
| [`Fifo.cfg`](Fifo.cfg)                             |         3 |         0 |     3 |          12,598 |    20 |
| [`Fifo.bounded.cfg`](Fifo.bounded.cfg)             |         1 |         2 |     3 |          18,872 |    20 |
| [`Fifo.crowded.cfg`](Fifo.crowded.cfg)             |         1 |         2 |     3 |          10,384 |    20 |
| [`Fifo.large.cfg`](Fifo.large.cfg)                 |         4 |         0 |     5 |         335,212 |    29 |
| [`Fifo.bounded.large.cfg`](Fifo.bounded.large.cfg) |         2 |         2 |     3 |          86,278 |    23 |

The bounded configurations hold at most two items, each weighing one or two, and three units of weight. Two producers can wait, except in `Fifo.crowded.cfg`, where they compete for one place. In `Fifo.bounded.large.cfg`, two consumers compete for one place instead. The other configurations never fill the queue.

The large configurations use several workers, so TLC can report a slightly different depth.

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
| [`ignore-count`](Fifo.ignore-count.cfg), [`ignore-weight`](Fifo.ignore-weight.cfg)                 | Accept an item only if it fits both limits               | `Bounded`                          |
| [`join-blindly`](Fifo.join-blindly.cfg)                                                            | Check the limit on waiting callers again on joining      | `Bounded`                          |
| [`barge-producer`](Fifo.barge-producer.cfg)                                                        | Refuse an immediate enqueue while others wait            | `ProducerOrder`                    |
| [`pass-heavy`](Fifo.pass-heavy.cfg)                                                                | Keep a light item behind a heavy one                     | `ProducerOrder`                    |
| [`take-quietly`](Fifo.take-quietly.cfg)                                                            | Start the loop when a dequeue frees space                | `NoStrandedProducer`               |
| [`leave-quietly`](Fifo.leave-quietly.cfg)                                                          | Start the loop when a producer leaves                    | `NoStrandedProducer`               |
| [`join-producer-quietly`](Fifo.join-producer-quietly.cfg)                                          | Start the loop after a producer joins                    | `NoStrandedProducer`               |
| [`ignore-overdue-producer`](Fifo.ignore-overdue-producer.cfg)                                      | Check the producer's deadline before accepting its item  | `InterruptionWins`                 |
| [`accept-interrupted`](Fifo.accept-interrupted.cfg)                                                | Leave the item with an interrupted producer              | `ProducerOwnership`                |
| [`admit-closed`](Fifo.admit-closed.cfg)                                                            | End the waits of producers when the queue closes         | `IntakeEnds`                       |

## Rendezvous

[`Rendezvous.tla`](Rendezvous.tla) models a queue with a capacity of zero, where a producer owns its item until a consumer takes it. In `Fifo.tla` every accepted item is buffered first, so a producer succeeds before anyone is sure to receive the item. Here both calls succeed in one step, which has to respect the interruptions of both.

A call that finds nobody ahead of it moves from `idle` to `calling` and looks for a peer that already waits. It checks the deadline of the oldest one, drops it if overdue and then tries the next. This can run abort listeners, which can use the queue, close it or interrupt the call itself, so each turn is its own action. If a listener closes the queue first, the call moves to `closing` and a later interruption changes nothing. Without a peer, an immediate call gives up and the others go on to `joining` and `waiting`, as in `Fifo.tla`. The loop pairs the oldest producer with the oldest consumer.

Only one caller or the loop runs at a time. Calls made meanwhile do not look for a peer. They join their line, and the loop that follows serves them. A call that finds no peer joins behind them, as a caller already does behind those who join while it subscribes. Arrival order is the order of joining.

| Action                          | Implementation behavior                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Call`                          | `enqueue()`, `tryEnqueue()`, `dequeue()` or `tryDequeue()` starts, and looks for a peer unless others are ahead or a handoff is in progress      |
| `Look`                          | One turn of `Delivery.meet()`. It ends the call, drops an overdue peer, exchanges the item or finds nobody. All but the second then run the loop |
| `Join`                          | The caller queues its wait and starts the loop, or is refused because the queue closed or too many wait                                          |
| `Deliver`                       | One turn of `Delivery.run()`. It drops an overdue caller, pairs two callers or stops                                                             |
| `Close`, `Dispose`, `EndClosed` | `close()` and `dispose()` end the call that looks for a peer and the waits, even during a handoff                                                |

`Resume`, `Expire` and `Interrupt` are as above. `Expire` also covers a call that is interrupted while it looks for a peer, because it subscribes to its sources only afterwards. A closed queue refuses a consumer that joins.

`Look` and `Deliver` check a deadline and hand the item over in one action. The implementation reads the clocks of both sides one after the other. A deadline that passes in between counts as later than the handoff.

The model ends the call that looks for a peer in the same step as `Close`. The implementation first applies the deadlines of everyone who waits, which can run listeners. The property test covers what those can do before the calls end.

### Properties

`Conservation`, `Bounded`, `InterruptionWins`, `IntakeEnds`, `Progress` and `Completion` have the same meaning as above. The [rendezvous tests](../../packages/admission/tests/rendezvous.portable.test.ts) replay the counterexamples, and the [property test](../../packages/admission/tests/queue.property.portable.test.ts) covers a queue without a buffer too.

| Property           | Meaning                                                                                                                                                               | Test                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `Conservation`     | An offered item is with its producer, was handed over or was kept, only once                                                                                          | `queue gives each value one owner…` in the property test                                                                  |
| `Handoff`          | A producer succeeds exactly when a consumer receives its item                                                                                                         | `confirms a value only once a consumer takes it`                                                                          |
| `ArrivalOrder`     | A caller is served only once everyone ahead on its side has left                                                                                                      | `serves both sides in arrival order`                                                                                      |
| `NoStrandedPeer`   | Outside a handoff, a producer and a consumer never both wait                                                                                                          | `is not stranded when…`, `finds no peer at once, but is served…`                                                          |
| `InterruptionWins` | An interruption before the handoff or closure wins on either side                                                                                                     | `wins on either side once the deadline has passed…`, `ends an %s() that a listener…`, `is reported even if the listener…` |
| `ClosureWins`      | Closure before an interruption ends a call that looks for a peer. The [closing tests](../../packages/admission/tests/closing.portable.test.ts) cover callers who wait | `gives way to closure if a listener closes the queue before…`                                                             |
| `IntakeEnds`       | A closed queue hands nothing over                                                                                                                                     | `prevents the handoff on every path…`                                                                                     |

### Explored bounds

Two callers on each side make a limited number of calls. Without that limit, abort listeners could add overdue consumers forever while a producer looks for one, and its call would never end.

| Configuration                                        | Producers wait | Items | Dequeues | Checks       | Distinct states | Depth |
| ---------------------------------------------------- | -------------: | ----: | -------: | ------------ | --------------: | ----: |
| [`Rendezvous.cfg`](Rendezvous.cfg)                   |              2 |     2 |        3 | Safety       |         130,756 |    20 |
| [`Rendezvous.crowded.cfg`](Rendezvous.crowded.cfg)   |              1 |     2 |        3 | Safety       |          95,540 |    20 |
| [`Rendezvous.live.cfg`](Rendezvous.live.cfg)         |              2 |     2 |        2 | `Completion` |          63,198 |    16 |
| [`Rendezvous.progress.cfg`](Rendezvous.progress.cfg) |              2 |     2 |        2 | `Progress`   |          63,198 |    16 |
| [`Rendezvous.large.cfg`](Rendezvous.large.cfg)       |              2 |     3 |        4 | Safety       |         832,518 |    27 |

As many consumers as producers can wait.

### Broken rules

| Configuration                                                                                                    | Broken rule                                                               | Violated property              |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------ |
| [`lose-item`](Rendezvous.lose-item.cfg), [`confirm-early`](Rendezvous.confirm-early.cfg)                         | Leave the item with its producer until the consumer is sure to receive it | `Conservation`, `Handoff`      |
| [`keep-producer`](Rendezvous.keep-producer.cfg)                                                                  | End the wait of the producer in the same step                             | `Conservation`                 |
| [`barge`](Rendezvous.barge.cfg)                                                                                  | Look for a peer only if nobody is ahead                                   | `ArrivalOrder`                 |
| [`newest-consumer`](Rendezvous.newest-consumer.cfg)                                                              | Serve the oldest consumer                                                 | `ArrivalOrder`                 |
| [`ignore-consumer`](Rendezvous.ignore-consumer.cfg), [`ignore-producer`](Rendezvous.ignore-producer.cfg)         | Check both deadlines before pairing two waits                             | `InterruptionWins`             |
| [`ignore-peer`](Rendezvous.ignore-peer.cfg)                                                                      | Check the deadline of a peer before the exchange                          | `InterruptionWins`             |
| [`ignore-caller`](Rendezvous.ignore-caller.cfg)                                                                  | Check whether a listener interrupted the call itself                      | `InterruptionWins`             |
| [`join-quietly`](Rendezvous.join-quietly.cfg), [`join-quietly-served`](Rendezvous.join-quietly-served.cfg)       | Start the loop after joining                                              | `NoStrandedPeer`, `Progress`   |
| [`call-quietly`](Rendezvous.call-quietly.cfg)                                                                    | Start the loop after looking for a peer                                   | `NoStrandedPeer`               |
| [`close-quietly`](Rendezvous.close-quietly.cfg), [`close-quietly-served`](Rendezvous.close-quietly-served.cfg)   | End the waits when the queue closes                                       | `NoStrandedPeer`, `Completion` |
| [`join-blindly`](Rendezvous.join-blindly.cfg)                                                                    | Check the limit on waiting callers again on joining                       | `Bounded`                      |
| [`pair-closed`](Rendezvous.pair-closed.cfg)                                                                      | End waits instead of pairing them once closed                             | `IntakeEnds`                   |
| [`call-closed`](Rendezvous.call-closed.cfg)                                                                      | End a call once a listener closed the queue                               | `IntakeEnds`                   |
| [`close-caller`](Rendezvous.close-caller.cfg)                                                                    | Report an interruption that came before closure                           | `InterruptionWins`             |
| [`forget-closure`](Rendezvous.forget-closure.cfg), [`close-search-quietly`](Rendezvous.close-search-quietly.cfg) | End a call that looks for a peer when the queue closes, and report that   | `ClosureWins`                  |

## Overflow

[`Overflow.tla`](Overflow.tla) extends `Fifo.tla` with strategies that discard an incoming item or evict buffered items for it. Waiting is `Offer` and refusing changes nothing. A discarded incoming item counts as accepted, because the queue takes responsibility for it.

A custom strategy is application code. The implementation refuses calls that it makes and pauses the delivery loop, so the queue stands still while it decides. Checking afterwards whether the caller was interrupted can run listeners and clocks that use the queue. The model therefore allows every other action between the decision and its commit, which has to validate the victims again. That covers more interleavings than the implementation has. It allows one custom decision at a time, although such a listener could cause another. Built-in strategies decide and commit in one action, also in between and while the delivery loop runs, where they can evict an item that a waiting consumer was about to receive.

| Action            | Implementation behavior                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `DiscardIncoming` | A value that would have to wait goes to discard handling                                                                  |
| `EvictOldest`     | `'evict-oldest'` removes the oldest values until the new one fits, and adds it                                            |
| `Nominate`        | A function returns the entries to evict. They can be too few                                                              |
| `InterruptPlan`   | The caller is interrupted while the function decides                                                                      |
| `Commit`          | `Overflow.apply()` replaces the values, or fails if the call was interrupted, the queue closed or the victims are invalid |
| `HandleDiscard`   | `onDiscard` receives one value, in an open queue too                                                                      |

`Deliver` checks a deadline and hands over or accepts an item in one action. In the implementation, reading the clock behind the deadline can evict the item or take the space without ending the wait, so it looks at both again and otherwise starts the turn over.

### Properties

`Conservation`, `Bounded`, `NoStrandedConsumer`, `NoStrandedProducer`, `InterruptionWins`, `ArrivalOrder` and `Completion` have the same meaning as above. The [overflow tests](../../packages/admission/tests/overflow.portable.test.ts) replay the counterexamples, and the [property test](../../packages/admission/tests/queue.property.portable.test.ts) runs every strategy.

| Property               | Meaning                                                                          | Test                                                                  |
| ---------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `DeliveryOrder`        | Items that reach a consumer do so in the order they were accepted                | `queue gives each value one owner…` in the property test              |
| `ReplacedTogether`     | Items are evicted only in the step that accepts the incoming one                 | `replaces the values it nominates in one step…`, `evicts nothing if…` |
| `WaiterOrder`          | Only an eviction lets an item pass waiting producers, and those keep their order | `can let a value pass producers that wait…`                           |
| `InterruptedKeeps`     | An interruption before the commit leaves the item with its producer              | `leaves the value with a producer that is interrupted meanwhile`      |
| `ClosedAcceptsNothing` | A closed queue accepts nothing, whatever was decided before                      | `leaves the value with a producer whose clock closes the queue…`      |

### Explored bounds

The queue holds at most two items and three units of weight. One consumer waits.

| Configuration                              | Producers | Items | Checks       | Distinct states | Depth |
| ------------------------------------------ | --------: | ----: | ------------ | --------------: | ----: |
| [`Overflow.cfg`](Overflow.cfg)             |         1 |     4 | Safety       |         855,434 |    23 |
| [`Overflow.live.cfg`](Overflow.live.cfg)   |         1 |     3 | `Completion` |         135,128 |    21 |
| [`Overflow.large.cfg`](Overflow.large.cfg) |         2 |     3 | Safety       |       1,296,880 |    25 |

### Broken rules

| Configuration                                                                              | Broken rule                                              | Violated property      |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------- | ---------------------- |
| [`lose-victims`](Overflow.lose-victims.cfg), [`lose-incoming`](Overflow.lose-incoming.cfg) | Pass every discarded item to discard handling            | `Conservation`         |
| [`evict-twice`](Overflow.evict-twice.cfg)                                                  | Check that every victim is still buffered                | `Bounded`              |
| [`commit-tight`](Overflow.commit-tight.cfg)                                                | Accept the item only if the victims make enough room     | `Bounded`              |
| [`evict-partly`](Overflow.evict-partly.cfg)                                                | Validate every victim before removing any                | `ReplacedTogether`     |
| [`commit-closed`](Overflow.commit-closed.cfg)                                              | Check for closure after the decision                     | `ClosedAcceptsNothing` |
| [`commit-interrupted`](Overflow.commit-interrupted.cfg)                                    | Check for interruption after the decision                | `InterruptedKeeps`     |
| [`evict-quietly`](Overflow.evict-quietly.cfg)                                              | Start the loop, because an eviction can free extra space | `NoStrandedProducer`   |

## Order

[`Order.tla`](Order.tla) extends `Fifo.tla` with items that leave by rank, and by arrival if their ranks are equal. The ranks are chosen at the start, so every combination is checked. The buffer holds items in the order they will leave, and an item finds its place as it is accepted.

Ranking runs application code, which can fail but cannot use the queue, so the model ranks and accepts an item in one action. If ranking fails for an enqueue that does not wait, nothing changes, which needs no action. If the loop accepts the item of a waiting producer, that producer alone is told. Nothing is compared to deliver an item, so a dequeue cannot fail.

| Action     | Implementation behavior                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `REnqueue` | As `Enqueue`, but `ItemBuffer.place()` puts the value behind those that rank as high                                               |
| `RAdmit`   | The loop accepts the value of the oldest producer, or drops it if overdue                                                          |
| `Fail`     | Ranking the value fails, which rejects the `enqueue()` of its producer. The loop goes on to the next one                           |
| `Serve`    | As in `Fifo.tla`. Reading the clock of the consumer can add a value that ranks higher, so the implementation chooses it afterwards |

A producer that is interrupted while its value is ranked keeps it. In the model, that is an `Interrupt` before the loop's turn. The model discards items by rank on disposal, while the implementation discards them by arrival. An eviction also ranks the incoming value before it changes anything. [`Displace.tla`](#displace) covers the one that goes by rank, and the property test covers the others.

The ranks also cover [aging](../../packages/admission/src/aging.ts) priorities. All of them rise at the same rate, so the order of two items is fixed once the later one is accepted. The [aging tests](../../packages/admission/tests/aging.portable.test.ts) check that this agrees with computing each priority at the instant of a selection.

### Properties

`Bounded`, `Conservation`, `NoStrandedConsumer`, `NoStrandedProducer`, `InterruptionWins`, `ArrivalOrder`, `ProducerOwnership`, `IntakeEnds`, `Exhaustion`, `HandledAfterCommit`, `Progress` and `Completion` have the same meaning as in `Fifo.tla`. The [order tests](../../packages/admission/tests/order.portable.test.ts) replay the counterexamples, and the [property test](../../packages/admission/tests/queue.property.portable.test.ts) runs ordered queues with values that cannot be ranked.

| Property             | Meaning                                                                       | Test                                                                                   |
| -------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `BestFirst`          | A consumer receives the item with the highest rank, and the oldest of those   | `serves larger numbers first and ties in arrival order…`, `agrees with a stable sort…` |
| `WaiterOrder`        | An item is accepted from a waiting producer only once everyone ahead has left | `serves producers and consumers in arrival order…`                                     |
| `ProducerOwnership`  | A producer whose item cannot be ranked keeps it                               | `that %s leaves the value with its producer`                                           |
| `NoStrandedProducer` | The loop goes on after a failure, so the next producer gets the space         | `tells only the producer whose value cannot be compared…`                              |

### Explored bounds

Items have one of two ranks. One consumer waits.

| Configuration                        | Producers | Items | Capacity (count, weight) | Checks                   | Distinct states | Depth |
| ------------------------------------ | --------: | ----: | ------------------------ | ------------------------ | --------------: | ----: |
| [`Order.cfg`](Order.cfg)             |         1 |     4 | 3, 4                     | Safety                   |          91,662 |    21 |
| [`Order.live.cfg`](Order.live.cfg)   |         1 |     3 | 2, 3                     | `Progress`, `Completion` |          21,142 |    18 |
| [`Order.large.cfg`](Order.large.cfg) |         2 |     4 | 3, 4                     | Safety                   |         796,976 |    25 |

### Broken rules

| Configuration                              | Broken rule                                           | Violated property    |
| ------------------------------------------ | ----------------------------------------------------- | -------------------- |
| [`ignore-rank`](Order.ignore-rank.cfg)     | Put an item ahead of those that rank lower            | `BestFirst`          |
| [`newest-tie`](Order.newest-tie.cfg)       | Put an item behind those that rank the same           | `BestFirst`          |
| [`accept-failed`](Order.accept-failed.cfg) | Leave an item that cannot be ranked with its producer | `ProducerOwnership`  |
| [`fail-quietly`](Order.fail-quietly.cfg)   | Go on with the next producer after a failure          | `NoStrandedProducer` |

## Displace

[`Displace.tla`](Displace.tla) extends `Order.tla` with `'evict-lowest'`. An item that does not fit replaces items that rank lower. If those would not make enough room, it is discarded and nothing else changes. No producer waits with this strategy.

| Action          | Implementation behavior                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Displace`      | `enqueue()` or `tryEnqueue()` ranks a value that does not fit, then evicts from the end of the order or discards the value. No application code runs between |
| `HandleDiscard` | `onDiscard` receives one value, whether or not the queue is still open                                                                                       |

A value whose priority or clock fails changes nothing, so it needs no action. The [eviction tests](../../packages/admission/tests/evict-lowest.portable.test.ts) replay the counterexamples, and the [property test](../../packages/admission/tests/queue.property.portable.test.ts) runs the strategy with random operations.

### Properties

`Bounded`, `Conservation`, `NoStrandedConsumer`, `InterruptionWins`, `ArrivalOrder`, `IntakeEnds`, `Exhaustion`, `BestFirst`, `Progress` and `Completion` have the same meaning as in `Order.tla`.

| Property         | Meaning                                                                                                          | Test                                                                |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `Atomic`         | The incoming item is lost alone, or takes the place of all that are lost in the same step                        | `evicts nothing if the lower priorities would not make enough room` |
| `LowestLeave`    | Every victim ranks below the incoming item and would have left after all that stay                               | `replaces the lowest…`, `discards the incoming value if nothing…`   |
| `NoNeedlessLoss` | The victims are no more than it takes, and the incoming item is lost only if all that rank lower free too little | `evicts as many as the weight takes…`, `agrees with a sort…`        |

### Explored bounds

The queue holds at most three items and four units of weight. Each item weighs one or two. One consumer waits.

| Configuration                              | Items | Ranks | Checks                   | Distinct states | Depth |
| ------------------------------------------ | ----: | ----: | ------------------------ | --------------: | ----: |
| [`Displace.cfg`](Displace.cfg)             |     4 |     2 | Safety                   |          37,994 |    18 |
| [`Displace.live.cfg`](Displace.live.cfg)   |     4 |     2 | `Progress`, `Completion` |          37,994 |    18 |
| [`Displace.large.cfg`](Displace.large.cfg) |     5 |     3 | Safety                   |       1,766,855 |    21 |

### Broken rules

| Configuration                                     | Broken rule                                                | Violated property |
| ------------------------------------------------- | ---------------------------------------------------------- | ----------------- |
| [`displace-tie`](Displace.displace-tie.cfg)       | Keep items that rank the same as the incoming one          | `LowestLeave`     |
| [`displace-higher`](Displace.displace-higher.cfg) | Keep items that rank higher                                | `LowestLeave`     |
| [`displace-more`](Displace.displace-more.cfg)     | Evict no more than it takes                                | `NoNeedlessLoss`  |
| [`displace-never`](Displace.displace-never.cfg)   | Accept the incoming item if evicting lower ones makes room | `NoNeedlessLoss`  |
| [`displace-partly`](Displace.displace-partly.cfg) | Evict nothing if the incoming item still would not fit     | `Atomic`          |
| [`lose-victims`](Displace.lose-victims.cfg)       | Pass every evicted item to discard handling                | `Conservation`    |

## Schedule

[`Schedule.tla`](Schedule.tla) models a queue whose `order.schedule` decides about each delivery. It stands alone, because `Fifo.tla` already covers weights, limits on waiting callers, overdue deadlines and discard handling. It adds decisions that stand until the queue changes, a timer and a scheduler that can fail.

The scheduler in the model selects the oldest item that is ready and otherwise asks to be woken for the next one. Each item becomes ready at an instant chosen at the start, or only once the queue is closed. The scheduler can fail at any decision, which stands for throwing and for returning something invalid. If it fails for a dequeue or an enqueue that does not wait, nothing changes, which needs no action. Failing to start the timer of a decision counts as failing to decide.

The scheduler and the time source can also interrupt callers while the queue stands still, which the model leaves out, as it does weights. [`schedule-reentry.portable.test.ts`](../../packages/admission/tests/schedule-reentry.portable.test.ts) covers both.

| Action             | Implementation behavior                                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `TryEnqueue`       | `ItemBuffer.place()` decides about the items that the queue will hold if a consumer waits, and starts the timer. `add()` adopts both          |
| `WaitForSpace`     | `enqueue()` starts to wait                                                                                                                    |
| `Dequeue`          | `dequeue()` with nobody ahead of it takes what `ItemBuffer.select()` selects. Otherwise it joins the line                                     |
| `Interrupt`        | A wait ends. The last consumer to leave takes the decision and its timer along                                                                |
| `Close`, `Dispose` | `close()` drops the decision, so that the loop asks again. `dispose()` drops it with the items                                                |
| `Tick`, `Fire`     | Time passes. The timer fires at its instant or later, drops the decision and starts the loop                                                  |
| `Decide`           | The loop asks the scheduler unless a decision stands, and starts the timer of a new one                                                       |
| `HandOver`         | The first consumer catches up with its deadline, whose listeners can use the queue. The selected item then goes to it if both are still there |
| `Admit`            | The loop accepts the value of the oldest producer, which decides first as in `TryEnqueue`. A failure ends only that wait                      |
| `Fail`             | The scheduler fails in the loop, which ends every wait and keeps the items                                                                    |

### Properties

[`schedule.property.portable.test.ts`](../../packages/admission/tests/schedule.property.portable.test.ts) compares the implementation with the same promises after every action. The tests named here cover what it does not reach.

| Property             | Meaning                                                                                                                | Tests                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `Conservation`       | Each accepted item is in the queue, with one consumer or discarded                                                     | `keeps waiting if the selected value was evicted`                    |
| `NeverEarly`         | No consumer receives an item before the scheduler could select it                                                      | `wakes a waiting consumer at the instant…`                           |
| `NoStrandedConsumer` | While a consumer waits at rest, a timer is due for an item that is ready and pending for one that will be              | `decides again when…`                                                |
| `NoStrandedProducer` | A producer waits only while the queue is full                                                                          | `lets producers wait while…`, `lets the next one in…`                |
| `NoIdleTimer`        | There is no timer once nobody waits                                                                                    | `is cancelled once nobody waits for it`, `leaves no wake-up behind…` |
| `FailureEndsWaits`   | Nobody is left waiting after the scheduler failed for good                                                             | `rejects every wait with its error and reports it`                   |
| `FailureKeepsItems`  | That failure loses, delivers and discards nothing                                                                      | `leaves the values to be recovered by disposal`                      |
| `OnlyAutonomous`     | The scheduler fails for good only at a decision that no call made for itself                                           | `fails the enqueue that…`, `fails only the waiting producer…`        |
| `Progress`           | A consumer does not wait forever for an item that becomes ready at a known instant, if time passes and due timers fire | `serves a loop`                                                      |

### Explored bounds

The queue holds at most two items and time has three instants. One of the callers is a producer.

| Configuration                              | Items | Callers | Checks     | Distinct states | Depth |
| ------------------------------------------ | ----: | ------: | ---------- | --------------: | ----: |
| [`Schedule.cfg`](Schedule.cfg)             |     3 |       2 | Safety     |         366,728 |    21 |
| [`Schedule.live.cfg`](Schedule.live.cfg)   |     2 |       2 | `Progress` |          34,912 |    17 |
| [`Schedule.large.cfg`](Schedule.large.cfg) |     4 |       3 | Safety     |      19,924,106 |    27 |

### Broken rules

| Configuration                                 | Broken rule                                                           | Violated property    |
| --------------------------------------------- | --------------------------------------------------------------------- | -------------------- |
| [`keep-decision`](Schedule.keep-decision.cfg) | Decide again when an item arrives                                     | `NoStrandedConsumer` |
| [`skip-timer`](Schedule.skip-timer.cfg)       | Start a timer for a wake-up                                           | `NoStrandedConsumer` |
| [`close-quietly`](Schedule.close-quietly.cfg) | Decide again when the queue closes                                    | `NoStrandedConsumer` |
| [`keep-timer`](Schedule.keep-timer.cfg)       | Cancel the timer when the last consumer leaves                        | `NoIdleTimer`        |
| [`assume-held`](Schedule.assume-held.cfg)     | Check that the selected item is still there after listeners could run | `Conservation`       |
| [`take-oldest`](Schedule.take-oldest.cfg)     | Skip older entries that are still unready                             | `NeverEarly`         |
| [`fail-quietly`](Schedule.fail-quietly.cfg)   | End every wait when the scheduler fails for good                      | `FailureEndsWaits`   |
| [`fail-lossy`](Schedule.fail-lossy.cfg)       | Keep the items then                                                   | `FailureKeepsItems`  |
| [`fail-others`](Schedule.fail-others.cfg)     | Fail only the enqueue whose item the scheduler failed for             | `OnlyAutonomous`     |

## Fair

[`Fair.tla`](Fair.tla) models the turns that groups take in a queue with `order.fairBy`. It stands alone, because waits, closure and capacity are the same as in `Fifo.tla` and `Schedule.tla`. Its groups have shares of 1 and 2.

The queue chooses the next item before it is certain that the consumer will receive it. Listeners can meanwhile add or evict items, or end the wait. The model therefore separates choosing from delivering. Any arrival, eviction or change of the scheduler can come between the two. If a call made meanwhile receives an item, the implementation chooses again, which the model covers as `Abandon` followed by another choice.

| Action            | Implementation behavior                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `Arrive`          | `Fairness.join()` adds the value to its group, which gets a place behind the others if it is new. A priority can put the value first |
| `Evict`           | An eviction, disposal or a value that was placed but not accepted. `Fairness.leave()` forgets the group with its last value          |
| `Hold`, `Release` | `order.schedule` selects none of the values of the group, or one of them again                                                       |
| `Choose`          | `Fairness.award()` finds the group that can pay for its next value after the fewest turns, without taking them one by one            |
| `Abandon`         | The consumer was interrupted, the value left or a nested call was served, so the choice has no effect                                |
| `Deliver`         | `Fairness.charge()` begins the turns that the choice counted and takes the weight off the credit of the group. The value then leaves |
| `Observe`         | None. It starts a new period, so that `FairShare` is checked for each one                                                            |

A `fairBy` or `share` function that fails changes nothing, so it needs no action.

### Properties

[`fair.property.portable.test.ts`](../../packages/admission/tests/fair.property.portable.test.ts) compares the implementation with turns taken one by one, and checks `FairShare` with random weights. The [fair](../../packages/admission/tests/fair.portable.test.ts) and [scheduled](../../packages/admission/tests/fair-schedule.portable.test.ts) tests replay the counterexamples.

| Property               | Meaning                                                                                                                                                             | Test                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `OnlyActiveGroups`     | A group has one place in the ring while it has items, and none otherwise                                                                                            | `forgets groups without values…`                                                                                                    |
| `NoIdleCredit`         | A group without items has no credit                                                                                                                                 | `starts a group that had no values without credit…`                                                                                 |
| `CreditBound`          | No group delivers what it cannot pay for. Between its turns, it has saved less than its heaviest item weighs, and during one at most its share in addition          | `saves up for values that weigh more…`, `saves nothing for a group that is held back again…`, `charges no turn that a nested call…` |
| `FairShare`            | While two groups can both deliver, the weights they receive, divided by their shares, differ by at most one turn and what each can have saved for its heaviest item | `two groups that have values throughout any period…`                                                                                |
| `OnlyDeliveriesCharge` | Credit changes only with a delivery, or is lost with the last item                                                                                                  | `charges nobody for…`                                                                                                               |
| `Progress`             | Every item leaves in the end, if deliveries go on and no group is held back forever                                                                                 | Follows from the comparison with turns taken one by one                                                                             |

### Explored bounds

Items weigh one or three, but only one in `Fair.paced.cfg`. There a turn is worth more than an item, so a group can be held back in the middle of one.

| Configuration                      | Groups | Items | Held back | Checks     | Distinct states | Depth |
| ---------------------------------- | -----: | ----: | --------- | ---------- | --------------: | ----: |
| [`Fair.cfg`](Fair.cfg)             |      2 |     5 | No        | Safety     |       1,094,801 |    17 |
| [`Fair.held.cfg`](Fair.held.cfg)   |      2 |     4 | Yes       | Safety     |         527,900 |    20 |
| [`Fair.paced.cfg`](Fair.paced.cfg) |      2 |     5 | Yes       | Safety     |         307,764 |    21 |
| [`Fair.live.cfg`](Fair.live.cfg)   |      2 |     4 | Yes       | `Progress` |         527,900 |    20 |
| [`Fair.large.cfg`](Fair.large.cfg) |      3 |     4 | Yes       | Safety     |       5,612,352 |    21 |

### Broken rules

| Configuration                             | Broken rule                                                           | Violated property      |
| ----------------------------------------- | --------------------------------------------------------------------- | ---------------------- |
| [`keep-group`](Fair.keep-group.cfg)       | Forget a group with its last item                                     | `OnlyActiveGroups`     |
| [`keep-credit`](Fair.keep-credit.cfg)     | Reset the credit of a group without items                             | `NoIdleCredit`         |
| [`never-save`](Fair.never-save.cfg)       | Begin as many turns as it takes to pay for a heavy item               | `CreditBound`          |
| [`credit-held`](Fair.credit-held.cfg)     | Give no credit to a group that is held back                           | `CreditBound`          |
| [`keep-turn`](Fair.keep-turn.cfg)         | End the turn of a group that is held back, without what is left of it | `CreditBound`          |
| [`count-items`](Fair.count-items.cfg)     | Charge the weight of an item, not one for each                        | `FairShare`            |
| [`ignore-share`](Fair.ignore-share.cfg)   | Make a turn worth the share of the group                              | `FairShare`            |
| [`charge-choice`](Fair.charge-choice.cfg) | Charge a group only once its item is delivered                        | `OnlyDeliveriesCharge` |

## Expire

[`Expire.tla`](Expire.tla) models a queue whose items expire. It stands alone, because weights, overflow strategies, limits on waiting callers and decisions that stand are in the models above. It adds one timer for all items, which can fire late, and a check of the time before each handoff. A `maxWait` ends a wait as an overdue deadline does in `Fifo.tla`, so it needs no model of its own.

Each item lasts for zero, one or two instants from when the queue accepts it, or forever. An absolute deadline only shortens that. The model lets a scheduler hold back some items for good, because otherwise nobody waits while the queue holds any. Consumers can then wait on a closed queue whose last item expires.

| Action         | Implementation behavior                                                                                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TryEnqueue`   | `enqueue()` or `tryEnqueue()`. A full queue first takes out what has expired. `Expirations.start()` begins the lifetime and starts an earlier timer before the item is added |
| `WaitForSpace` | `enqueue()` starts to wait, because taking out expired items made too little room                                                                                            |
| `Dequeue`      | `dequeue()` with nobody ahead of it takes out expired items and then the next one, or joins the line                                                                         |
| `Interrupt`    | A wait ends, also by its `maxWait`                                                                                                                                           |
| `Close`        | `close()`. Items that are left still expire                                                                                                                                  |
| `Dispose`      | `dispose()` first takes out expired items, so that they keep their own reason                                                                                                |
| `Tick`, `Fire` | Time passes. The timer fires when it is due or later, takes out every expired item, starts a timer for the next one and runs the loop                                        |
| `Choose`       | The loop finds the item for the first consumer, which then catches up with its deadline. That can take time                                                                  |
| `HandOver`     | `Exchange.expire()` reads the clock again. The item goes to the consumer unless it has expired or either has left                                                            |
| `Admit`        | The loop accepts the value of the oldest producer, whose lifetime starts only now, or discards it if that has run out                                                        |
| `Handle`       | `Discards.handle()` passes an item to `onDiscard` once the change is complete                                                                                                |

`HandOver` checks the consumer and the item in one action. The implementation reads the clock of the consumer first and that of the queue last. A `maxWait` or deadline that passes in between counts as later than the handoff. The model leaves out a time source that fails, which [`expiration-failure.portable.test.ts`](../../packages/admission/tests/expiration-failure.portable.test.ts) covers.

### Properties

[`expiration.property.portable.test.ts`](../../packages/admission/tests/expiration.property.portable.test.ts) compares the implementation with the same promises after every action, for each kind of order. The tests named here replay the counterexamples.

| Property             | Meaning                                                                                         | Tests                                                                                        |
| -------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `Conservation`       | Each item is in the queue, with one consumer or discarded once                                  | `no value is delivered late or lost if timers never fire`                                    |
| `NeverLate`          | No consumer receives an expired item, however late the timer is                                 | `an expired value is never delivered`, `a value that expires while its consumer is checked…` |
| `RightReason`        | The reason is `expired` exactly if the time of the item had run out                             | `disposal tells expired values from others`                                                  |
| `FullLife`           | A lifetime starts when the queue accepts the item                                               | `makes room for waiting producers, whose lifetimes only then start`                          |
| `TimerCovers`        | There is a timer no later than the next expiration                                              | `expires in order of time…`                                                                  |
| `NoIdleTimer`        | There is no timer without an item that expires                                                  | `can be delivered until then…`                                                               |
| `NoStrandedConsumer` | No consumer waits at rest for an item it could have, or on a closed queue without items         | `ends the waits on a closed queue when the last value expires`                               |
| `NoStrandedProducer` | A producer waits at rest only while the queue is full                                           | `makes room for waiting producers…`                                                          |
| `Reclaimed`          | An item that expires reaches a consumer or discard handling, if time passes and due timers fire | `leaves an idle queue when its time has run out`                                             |

### Explored bounds

One consumer and one waiting producer use the queue, and time has three instants.

| Configuration                          | Items | Capacity | Checks      | Distinct states | Depth |
| -------------------------------------- | ----: | -------: | ----------- | --------------: | ----: |
| [`Expire.cfg`](Expire.cfg)             |     2 |        1 | Safety      |         413,344 |    18 |
| [`Expire.live.cfg`](Expire.live.cfg)   |     2 |        2 | `Reclaimed` |         278,249 |    17 |
| [`Expire.large.cfg`](Expire.large.cfg) |     3 |        2 | Safety      |       9,454,692 |    22 |

### Broken rules

| Configuration                                   | Broken rule                                                | Violated property    |
| ----------------------------------------------- | ---------------------------------------------------------- | -------------------- |
| [`skip-recheck`](Expire.skip-recheck.cfg)       | Check the time again before the handoff                    | `NeverLate`          |
| [`keep-later`](Expire.keep-later.cfg)           | Replace the timer for an item that expires earlier         | `TimerCovers`        |
| [`fire-once`](Expire.fire-once.cfg)             | Start the next timer when one fires                        | `TimerCovers`        |
| [`keep-timer`](Expire.keep-timer.cfg)           | Cancel the timer with the last item that expires           | `NoIdleTimer`        |
| [`expire-quietly`](Expire.expire-quietly.cfg)   | Run the loop after an expiration, for waiting producers    | `NoStrandedProducer` |
| [`strand-closed`](Expire.strand-closed.cfg)     | The same, for consumers of a closed queue                  | `NoStrandedConsumer` |
| [`lose-expired`](Expire.lose-expired.cfg)       | Pass expired items to discard handling                     | `Conservation`       |
| [`start-early`](Expire.start-early.cfg)         | Start the lifetime at acceptance, not when the wait begins | `FullLife`           |
| [`dispose-expired`](Expire.dispose-expired.cfg) | Take out expired items before disposal discards the others | `RightReason`        |

## Readiness

[`Readiness.tla`](Readiness.tla) models callers that wait until the queue is ready, and the watermarks that pause intake. It stands alone, because the ownership of items, overflow strategies and expiration are in the models above. Whatever frees space there starts the loop, as `Take` does here. Consumers that wait matter only without a buffer, where the queue is ready while one does.

Items weigh one or two. Each caller that watches has a weight of its own, so the queue can be ready for some of them only.

| Action         | Implementation behavior                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| `TryEnqueue`   | `enqueue()` or `tryEnqueue()` accepts an item. Watermarks play no part                                       |
| `WaitForSpace` | `enqueue()` starts to wait                                                                                   |
| `Take`         | `tryDequeue()` takes an item. It runs the loop only if a producer waits or `Backpressure.attentive`          |
| `WhenReady`    | `whenReady()` fulfills at once or joins the line                                                             |
| `Interrupt`    | A wait ends, also by its `maxWait`. That of a producer can make the queue ready                              |
| `Close`        | `close()` ends every wait                                                                                    |
| `Admit`        | The loop accepts the value of the oldest producer                                                            |
| `Report`       | `Backpressure.advance()` publishes `intake.paused` or `intake.resumed`, once producers cannot proceed        |
| `Choose`       | `Backpressure.advance()` finds a caller that the queue is ready for, which then catches up with its deadline |
| `Tell`         | The caller is told if the queue is still ready for it. Listeners can have used the space                     |

`Choose` looks for the next caller after each one that was told. The implementation goes on along the line instead and looks at each caller again, which has the same effect.

The model leaves out what only other code can cause, which tests cover:

- A scheduler or time source can interrupt a producer while the queue stands still, so the loop cannot run until it is done. `Exchange.resumeWithout()` or the end of `Expirations.#look` runs it then (`is told if the scheduler interrupts the only producer ahead`, `is told if the clock interrupts the producer ahead…`).
- A scheduler that fails for good ends every wait and the reports, as closure does (`ends if the scheduler fails for good`, `no longer apply once the scheduler failed for good`).
- Without a buffer, the queue is ready while a consumer waits and no producer does (`tells of a consumer if the queue has no buffer`).

### Properties

[`readiness.property.portable.test.ts`](../../packages/admission/tests/readiness.property.portable.test.ts) compares the implementation with the same promises after every action. The tests named here replay the counterexamples.

| Property             | Meaning                                                                                     | Tests                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `WithinCapacity`     | The queue never holds more than its capacity, whatever the watermarks say                   | `refuse nothing. Only the capacity does`                                                     |
| `NoRetainedWait`     | The queue keeps a wait exactly as long as its caller waits                                  | `ends with the reason of an interruption and is forgotten`                                   |
| `MarksHold`          | At rest, intake is paused at either high mark and not once both levels are low              | `pause intake at the high mark until the queue is down to the low one`                       |
| `Hysteresis`         | Intake pauses only at a high mark and resumes only once both levels are low                 | `pause at either high mark and resume once both levels are low`                              |
| `Truthful`           | A caller is told only if its item would be accepted at that moment and intake is not paused | `goes on if a listener takes the space just before its caller is told`                       |
| `NoStrandedWatcher`  | No caller waits at rest for a queue that is ready for it, or that is closed                 | `tells everyone whose value would fit…`, `waits behind a producer whose value does not fit…` |
| `NoStrandedProducer` | Callers that were told keep no space from a producer                                        | `reserves nothing, so another producer can take the space first`                             |
| `Answered`           | Every wait ends if consumers go on and producers stop                                       | `work again after each of many crossings`                                                    |

### Explored bounds

| Configuration                                | Producers | Callers that watch | Items | Capacity          | Checks     | Distinct states | Depth |
| -------------------------------------------- | --------: | -----------------: | ----: | ----------------- | ---------- | --------------: | ----: |
| [`Readiness.cfg`](Readiness.cfg)             |         1 |                  2 |     5 | 3 items, weight 4 | Safety     |         181,644 |    21 |
| [`Readiness.live.cfg`](Readiness.live.cfg)   |         1 |                  1 |     4 | 3 items, weight 4 | `Answered` |          12,718 |    17 |
| [`Readiness.large.cfg`](Readiness.large.cfg) |         2 |                  2 |     7 | 4 items, weight 6 | Safety     |       4,074,192 |    27 |

### Broken rules

| Configuration                                    | Broken rule                                                            | Violated property    |
| ------------------------------------------------ | ---------------------------------------------------------------------- | -------------------- |
| [`reserve`](Readiness.reserve.cfg)               | Keep no space for a caller that was told                               | `NoStrandedProducer` |
| [`resume-early`](Readiness.resume-early.cfg)     | Resume at the low mark, not as soon as the level is below the high one | `Hysteresis`         |
| [`resume-either`](Readiness.resume-either.cfg)   | Resume only once both levels are low                                   | `Hysteresis`         |
| [`pass-producers`](Readiness.pass-producers.cfg) | Let producers that wait go first                                       | `Truthful`           |
| [`skip-recheck`](Readiness.skip-recheck.cfg)     | Look again after the caller has caught up with its deadline            | `Truthful`           |
| [`take-quietly`](Readiness.take-quietly.cfg)     | Run the loop after an item was taken, even if no producer waits        | `MarksHold`          |
| [`leave-quietly`](Readiness.leave-quietly.cfg)   | Run the loop after a producer was interrupted                          | `NoStrandedWatcher`  |
| [`tell-one`](Readiness.tell-one.cfg)             | Tell every caller that the queue is ready for                          | `NoStrandedWatcher`  |
| [`keep-watcher`](Readiness.keep-watcher.cfg)     | Forget a wait that was interrupted                                     | `NoRetainedWait`     |
| [`close-quietly`](Readiness.close-quietly.cfg)   | End the waits for readiness on closure                                 | `NoStrandedWatcher`  |

[`advisory`](Readiness.advisory.cfg) breaks no rule. It checks `Reserved`, which the queue does not promise, and finds another producer that takes the space before the caller that was told resumes.
