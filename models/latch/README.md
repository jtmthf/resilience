# Countdown latch

[`Latch.tla`](Latch.tla) models a latch that opens for good once it has received a fixed number of reports. Waiting reserves nothing, so there is no handoff as in the [semaphore model](../semaphore/README.md). The risks are a lost or invented report, a latch that shuts again and a waiter left behind.

A wait moves through `idle → waiting → fulfilled, interrupted or rejected → idle`. The latch moves through `counting → opening → open` or `counting → closing → closed`.

`opening` and `closing` are a `countDown()` or `close()` call in progress. The call first looks for waits whose deadline has passed, which can run abort listeners that use the same latch. Each step of the call is therefore its own action. Between steps the model also allows calls that no listener makes, so it covers more interleavings than the implementation has.

## Transitions

[CountdownLatch](../../packages/sync/src/countdown-latch.ts) keeps the count and delegates waits to a manual-reset [AsyncSignal](../../packages/sync/src/async-signal.ts).

| Action      | Implementation behavior                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| `Wait`      | `wait()` returns a promise that has fulfilled, has rejected or is pending                              |
| `Resume`    | The caller's continuation runs in a later microtask                                                    |
| `Expire`    | A deadline passes before its timer fires                                                               |
| `Interrupt` | A signal, cancellation or deadline ends a pending wait                                                 |
| `CountDown` | `countDown()` lowers the count and returns true. The last report starts opening the latch              |
| `Close`     | `close()` starts closing a latch that has yet to open                                                  |
| `Finish`    | The signal is set or closed, which ends every remaining wait before `countDown()` or `close()` returns |

The model leaves out calls that change nothing: `countDown()` returning false, `close()` on an open or closed latch, and waits rejected before they start. A clock that fails while its deadline is checked rejects that wait, so it counts as an interruption.

## Properties

The [property test](../../packages/sync/tests/countdown-latch.property.portable.test.ts) runs random operations against the latch and a plain restatement of these rules, with listeners that report and close. The [portable tests](../../packages/sync/tests/countdown-latch.portable.test.ts) below replay the counterexamples.

| Property           | Meaning                                                                                                        | Test                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `Conservation`     | Each `countDown()` that returns true lowers the count by one, and nothing else does                            | `stays open for later waits and refuses further reports`                 |
| `OpensAtZero`      | The latch opens exactly when the last report arrives                                                           | `stays closed when the listener of an overdue deadline reports…`         |
| `OpensPermanently` | A latch whose count is zero never closes or counts again                                                       | `stays open after close`, `stays open when the listener…`                |
| `NoStrandedWaiter` | Nobody still waits once the latch has opened or closed                                                         | `opens for every waiter in arrival order when the last report arrives`   |
| `Independence`     | Interrupting a wait changes neither the count nor another wait                                                 | `ends by its signal/scope without changing the count or the other waits` |
| `InterruptionWins` | A wait whose deadline passed before the latch began to open or close is interrupted, even if its timer is late | `reports a deadline that expired before countDown/close…`                |
| `Served`           | Once the latch opens or closes, every wait ends                                                                | Follows from the property test, which compares the outcome of every wait |

`Served` assumes that the host keeps running microtasks and that abort listeners return. A latch opens only if callers make every report. Nothing in the model obliges them to, so a wait can otherwise last until it is interrupted or the latch closes.

## Explored bounds

Tasks wait again after they finish. Every reachable state is checked within these bounds.

| Configuration                        | Tasks | Reports | Distinct states | Depth |
| ------------------------------------ | ----: | ------: | --------------: | ----: |
| [`Latch.cfg`](Latch.cfg)             |     3 |       2 |             401 |    10 |
| [`Latch.empty.cfg`](Latch.empty.cfg) |     2 |       0 |               4 |     3 |
| [`Latch.large.cfg`](Latch.large.cfg) |     5 |       4 |          10,431 |    16 |

The large configuration uses several workers, so TLC can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                                                    | Broken rule                                      | Violated property            |
| -------------------------------------------------------------------------------- | ------------------------------------------------ | ---------------------------- |
| [`count-interrupted`](Latch.count-interrupted.cfg)                               | Leave the count alone when a wait is interrupted | `Independence`               |
| [`share-interruption`](Latch.share-interruption.cfg)                             | Interrupt one wait at a time                     | `Independence`               |
| [`accept-late`](Latch.accept-late.cfg)                                           | Refuse reports after the latch opens             | `Conservation`               |
| [`close-open`](Latch.close-open.cfg)                                             | Ignore `close()` after the latch opens           | `OpensPermanently`           |
| [`count-while-closing`](Latch.count-while-closing.cfg)                           | Refuse reports as soon as `close()` begins       | `OpensAtZero`                |
| [`wake-one`](Latch.wake-one.cfg), [`wake-one-served`](Latch.wake-one-served.cfg) | Wake every waiter                                | `NoStrandedWaiter`, `Served` |
| [`ignore-overdue`](Latch.ignore-overdue.cfg)                                     | Check for overdue deadlines before ending waits  | `InterruptionWins`           |

### The report accepted while closing

`Latch.count-while-closing.cfg` finds a latch that receives its last report and closes anyway. The reporter was told that its report counted, yet every waiter is rejected. `CountdownLatch` therefore marks itself closed before it closes its signal.

| Step                                           | Phase      | Count | Reports accepted |
| ---------------------------------------------- | ---------- | ----: | ---------------: |
| Start                                          | `counting` |     2 |                0 |
| `countDown()` returns true                     | `counting` |     1 |                1 |
| `close()` is called                            | `closing`  |     1 |                1 |
| An abort listener's `countDown()` returns true | `closing`  |     0 |                2 |
