# Barrier

[`Barrier.tla`](Barrier.tla) models a barrier that releases a fixed number of participants together and then starts the next round. A round is one barrier generation. An interrupted participant breaks its round for the others, and the barrier refuses arrivals until it is reset. The risks are a participant that succeeds without the others, a peer left waiting and a late event that ends the wrong round.

An arrival moves through `idle → waiting → released, interrupted, broken or closed → idle`. One that turns out to be interrupted already moves through `failing` instead. A round moves from `open` to `completed`, `broken` or `closed` and never changes again.

Completing, resetting and closing first look for interruptions that the barrier has yet to notice. That can run abort listeners, which can use the same barrier, so each step of such a call is its own action. Between steps the model also allows calls that no listener makes, so it covers more interleavings than the implementation has.

## Transitions

[Barrier](../../packages/sync/src/barrier.ts) keeps an open round with its waits, the error of a broken one or its closure. It replaces the round's object when the round ends, so a late event can tell that its round is over.

| Action                             | Implementation behavior                                                                                  |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `Arrive`                           | `arriveAndWait()` joins the open round, or rejects because the barrier is broken or closed               |
| `ArriveInterrupted`, `FailArrival` | An arrival finds itself interrupted, which can run listeners, and then breaks the round it was meant for |
| `Resume`                           | The caller's continuation runs in a later microtask                                                      |
| `Expire`                           | A deadline passes before its timer fires, or a signal aborts and another listener hears of it first      |
| `Interrupt`                        | The barrier notices an interruption, which ends that wait and breaks the round                           |
| `FinishComplete`                   | The last arrival releases the round and starts the next                                                  |
| `Reset`, `FinishReset`             | `reset()` breaks an occupied round, ends its waits and opens the next                                    |
| `Close`, `FinishClose`             | `close()` closes the barrier                                                                             |
| `EndPeers`                         | The other participants of a broken or closed round reject before the call that ended it returns          |

The model leaves out calls that change nothing, such as a reset while nobody waits. A clock that fails while its deadline is checked rejects that arrival, so it counts as an interruption, as do invalid options.

## Properties

The [property test](../../packages/sync/tests/barrier.property.portable.test.ts) runs random operations against the barrier and a plain restatement of these rules, with listeners that arrive, reset and close. The [portable tests](../../packages/sync/tests/barrier.portable.test.ts) below replay the counterexamples.

| Property           | Meaning                                                                                  | Test                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `SharedOutcome`    | Nobody succeeds in a round that failed another participant                               | `keeps the reason of its signal/scope and breaks the round…`                |
| `ReleasedTogether` | A round completes with exactly the required participants and releases them in one step   | `releases every participant in arrival order…`, `keeps an extra arrival…`   |
| `OutcomeFinal`     | The outcome and cause of a round that is over never change                               | `leaves the reason to each of several…`, `leaves a completed round alone`   |
| `Isolation`        | A round ends before the next opens                                                       | `breaks an occupied round without a cause before it opens the next`         |
| `BrokenRefuses`    | A caller only waits in the current round, and only while it is open                      | `keeps the reason of its signal/scope and breaks the round…`                |
| `OwnCause`         | Only a round's own participant or a reset breaks it                                      | `leaves the next round alone…`, `leaves the round alone that a listener…`   |
| `InterruptionWins` | An interruption that came before a call wins, even if the barrier had yet to notice it   | `breaks the round at the final arrival if its deadline had passed…`         |
| `FirstCause`       | A reset is not blamed for a round that an interruption had already doomed                | `names an earlier interruption as the cause even if its timer is late`      |
| `Served`           | Calls finish, and nobody still waits for a round that is over or has enough participants | Follows from the property test, which compares the outcome of every arrival |

`Served` assumes that the host keeps running microtasks and that abort listeners return. A round completes only if enough participants arrive. Nothing in the model obliges them to, so a wait can otherwise last until it is interrupted, or the barrier is reset or closed.

## Explored bounds

Tasks arrive again after they finish. A reset or closure starts only while at most one other call is in progress. Every reachable state is checked within these bounds.

| Configuration                              | Tasks | Participants | Rounds | Distinct states | Depth |
| ------------------------------------------ | ----: | -----------: | -----: | --------------: | ----: |
| [`Barrier.cfg`](Barrier.cfg)               |     2 |            2 |      2 |          37,499 |    21 |
| [`Barrier.spare.cfg`](Barrier.spare.cfg)   |     3 |            2 |      1 |          25,917 |    17 |
| [`Barrier.single.cfg`](Barrier.single.cfg) |     2 |            1 |      2 |          32,820 |    22 |
| [`Barrier.trio.cfg`](Barrier.trio.cfg)     |     4 |            3 |      1 |          15,071 |    21 |
| [`Barrier.large.cfg`](Barrier.large.cfg)   |     3 |            2 |      2 |         130,832 |    23 |

The last two check safety alone and treat tasks as interchangeable, so they count each group of equivalent states once. The large configuration uses several workers, so TLC can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                                                        | Broken rule                                              | Violated property            |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------- | ---------------------------- |
| [`leave-quietly`](Barrier.leave-quietly.cfg)                                         | Break the round when a participant is interrupted        | `SharedOutcome`              |
| [`overfill`](Barrier.overfill.cfg)                                                   | Complete a round with exactly the required participants  | `ReleasedTogether`           |
| [`wake-one`](Barrier.wake-one.cfg), [`wake-one-served`](Barrier.wake-one-served.cfg) | Release every participant                                | `ReleasedTogether`, `Served` |
| [`ignore-overdue`](Barrier.ignore-overdue.cfg)                                       | Look for earlier interruptions before completing         | `InterruptionWins`           |
| [`late-notification`](Barrier.late-notification.cfg)                                 | Ignore interruptions of participants that were released  | `OwnCause`                   |
| [`break-successor`](Barrier.break-successor.cfg)                                     | Break only the round that a failed arrival was meant for | `OwnCause`                   |
| [`replace-cause`](Barrier.replace-cause.cfg)                                         | Keep the first cause of a broken round                   | `OutcomeFinal`               |
| [`join-broken`](Barrier.join-broken.cfg)                                             | Refuse arrivals while broken                             | `BrokenRefuses`              |
| [`abandon`](Barrier.abandon.cfg)                                                     | Break an occupied round before opening the next          | `Isolation`                  |
| [`hide-cause`](Barrier.hide-cause.cfg)                                               | Look for earlier interruptions before resetting          | `FirstCause`                 |

### The arrival that breaks its successor

`Barrier.break-successor.cfg` finds an arrival that breaks a round it never belonged to. Checking whether an arrival is already interrupted can enforce its overdue deadline, whose listeners can reset the barrier. `Barrier` therefore remembers which round was current when the arrival began and leaves any other alone.

| Step                                               | Round | First round | Second round |
| -------------------------------------------------- | ----: | ----------- | ------------ |
| `a` arrives                                        |     1 | open        |              |
| `a` is interrupted                                 |     1 | broken      |              |
| `b` arrives and finds itself interrupted           |     1 | broken      |              |
| A listener of that interruption resets the barrier |     2 | broken      | open         |
| `b` fails and breaks the current round             |     2 | broken      | broken       |
