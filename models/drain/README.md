# Drain

[`Drain.tla`](Drain.tla) models a controller that stops accepting participants, learns when none are left and can accept them again. Unlike a [latch](../latch/README.md), it has no fixed number of reports, and it can go through any number of cycles. The risks are a participant that joins unseen while the cycle ends, one that is forgotten when the controller resumes, and an observer that waits for a later cycle or receives its result.

Registration moves through `open ⇄ paused → closed`, and can also close from `open`. A cycle begins whenever registration leaves `open`, and moves from `pending` to `drained` or `resumed`.

A cycle has its result in the same step as the release, drain or resume that caused it. Its observers are told in a later action, `Tell`. Telling them first looks for waits whose deadline has passed, which can run abort listeners that use the same controller. Between the two steps the model also allows calls that no listener makes, so it covers more interleavings than the implementation has.

## Transitions

[DrainController](../../packages/admission/src/drain-controller.ts) counts participants. Each [DrainCycle](../../packages/admission/src/drain-cycle.ts) keeps its own result and delegates waits to a manual-reset [AsyncSignal](../../packages/sync/src/async-signal.ts).

| Action      | Implementation behavior                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------- |
| `Register`  | `tryRegister()` returns a registration                                                                        |
| `Release`   | The first `release()` of a registration. The last participant drains the cycle                                |
| `Drain`     | `drain()` on an open controller closes registration and looks for participants at once                        |
| `Observe`   | `drain()` returns a promise for the cycle that is in progress or has ended                                    |
| `Resume`    | `resume()` opens registration. An unfinished cycle ends as `resumed`                                          |
| `Close`     | `close()` begins a last cycle or makes the current one permanent                                              |
| `Tell`      | The signal of the cycle is set, which ends its remaining waits before `release()`, `drain()` or others return |
| `Expire`    | A deadline passes before its timer fires                                                                      |
| `Interrupt` | A signal, cancellation or deadline ends a pending wait                                                        |
| `Continue`  | The observer's continuation runs in a later microtask                                                         |

The model leaves out calls that change nothing: a refused `tryRegister()`, a repeated `release()`, `resume()` on an open or closed controller, a repeated `close()`, and waits rejected before they start. A clock that fails while its deadline is checked rejects that wait, so it counts as an interruption. It also leaves out events. Those of a change that ends a cycle are delivered only after `Tell`, and the property test checks that their handler can no longer interrupt a wait of that cycle.

## Properties

The [property test](../../packages/admission/tests/drain.property.portable.test.ts) runs random operations against the controller and a plain restatement of these rules, with listeners that register, release, resume and close. The tests below are in [`drain.portable.test.ts`](../../packages/admission/tests/drain.portable.test.ts) and [`drain-interruption.portable.test.ts`](../../packages/admission/tests/drain-interruption.portable.test.ts).

| Property           | Meaning                                                                                       | Test                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `Conservation`     | The controller counts exactly the registrations that have yet to be released                  | `counts each registration once, however often it is released`                 |
| `DrainedIsEmpty`   | Until registration opens again, a cycle is drained exactly when there are no participants     | `finishes once every participant has released`, `finishes at once without…`   |
| `Definite`         | Only the latest cycle can be unfinished, and only while registration is closed                | `ends an unfinished drain as resumed and carries its participants…`           |
| `ResultStands`     | A cycle that has ended keeps its result                                                       | `leaves the result of a finished drain alone`                                 |
| `OwnResult`        | An observer receives the result of the cycle it asked about                                   | `can resume while the last release ends the drain, which stays drained`       |
| `Carried`          | Resuming leaves every participant in place                                                    | `ends an unfinished drain as resumed and carries its participants…`           |
| `Independence`     | Interrupting an observer changes neither the participants, a cycle nor another wait           | `ends by its signal/scope without releasing anyone or ending the other waits` |
| `InterruptionWins` | A wait whose deadline passed before its cycle ended is interrupted, even if its timer is late | `reports a deadline that expired before release/resume…`                      |
| `ClosedForever`    | A closed controller never opens again                                                         | `lets the participants that are left finish, and refuses others for good`     |
| `Served`           | Once a cycle has ended, every wait for it ends                                                | Follows from the property test, which compares the outcome of every wait      |

`Served` assumes that the host keeps running microtasks and that abort listeners return. Nothing in the model obliges a participant to release, so a drain can otherwise last until somebody resumes.

## Explored bounds

Participants register and observers wait again after they finish. Every reachable state is checked within these bounds. TLC and TLX report the same numbers.

| Configuration                        | Participants | Observers | Cycles | Distinct states | Depth |
| ------------------------------------ | -----------: | --------: | -----: | --------------: | ----: |
| [`Drain.cfg`](Drain.cfg)             |            2 |         2 |      2 |           4,290 |    15 |
| [`Drain.large.cfg`](Drain.large.cfg) |            3 |         3 |      3 |         581,666 |    22 |

The large configuration uses several workers, so TLC can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                          | Broken rule                                              | Violated property  |
| ------------------------------------------------------ | -------------------------------------------------------- | ------------------ |
| [`count-first`](Drain.count-first.cfg)                 | Close registration and look for participants in one step | `DrainedIsEmpty`   |
| [`register-late`](Drain.register-late.cfg)             | Refuse participants during a drain                       | `DrainedIsEmpty`   |
| [`drain-quietly`](Drain.drain-quietly.cfg)             | End the cycle with the last release                      | `DrainedIsEmpty`   |
| [`release-twice`](Drain.release-twice.cfg)             | Ignore a second release                                  | `Conservation`     |
| [`interrupt-releases`](Drain.interrupt-releases.cfg)   | Leave participants alone when a wait is interrupted      | `Independence`     |
| [`forget-participants`](Drain.forget-participants.cfg) | Carry participants into the next cycle                   | `Carried`          |
| [`resume-quietly`](Drain.resume-quietly.cfg)           | End an unfinished cycle when resuming                    | `Definite`         |
| [`rewrite-result`](Drain.rewrite-result.cfg)           | Keep the result of a finished cycle when resuming        | `ResultStands`     |
| [`read-latest`](Drain.read-latest.cfg)                 | Give observers the result of their own cycle             | `OwnResult`        |
| [`resume-closed`](Drain.resume-closed.cfg)             | Refuse to resume after closure                           | `ClosedForever`    |
| [`ignore-overdue`](Drain.ignore-overdue.cfg)           | Check for overdue deadlines before telling the observers | `InterruptionWins` |
| [`tell-one`](Drain.tell-one.cfg)                       | Tell every observer of a cycle                           | `Served`           |

### The participant that joins unseen

`Drain.count-first.cfg` finds a `drain()` that sees no participants, lets one register and then closes registration. It reports `drained` while that participant works. `DrainController` therefore closes registration first and runs no other code, such as an abort listener or an observer of events, before it has looked at the count and fixed the result.
