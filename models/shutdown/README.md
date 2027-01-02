# Shutdown

[`Shutdown.tla`](Shutdown.tla) models a shutdown that stops components in stages, asks them to cancel after a grace period, and after a second period tells its callers what is left. The work of a component uses the resources of every later stage. The risks are a resource that closes while it is in use, work that is forgotten once the callers have their report, and a caller that changes the shutdown for the others.

The shutdown moves through `ready → stopping → cancelling → incomplete`, and from any of them but the first to `complete`.

The last component of a stage begins the next stage in the same step. The report exists in the same step as the change that caused it, and callers are told in a later action, `Tell`. As in the [drain](../drain/README.md), telling them can run abort listeners that use the same shutdown.

## Transitions

[Shutdown](../../packages/admission/src/shutdown.ts) keeps the state and the report. It delegates waits to a manual-reset [AsyncSignal](../../packages/sync/src/async-signal.ts), which the drain model covers with overdue deadlines.

| Action      | Implementation behavior                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| `Begin`     | The first `run()` starts the grace period and calls `stop` of every component in the first stage        |
| `End`       | A `stop` or `cancel` returns, throws, or its promise settles. The last one of its stage begins the next |
| `GraceEnds` | The first timer fires. `cancel` is called for what is still stopping, and the second timer starts       |
| `WaitEnds`  | The second timer fires. Callers get an incomplete report and nothing else changes                       |
| `Join`      | `run()` returns a promise for the report                                                                |
| `Tell`      | The signal is set, which ends the remaining waits                                                       |
| `Interrupt` | A signal, cancellation or deadline ends one wait                                                        |
| `Leave`     | The caller's continuation runs in a later microtask                                                     |

The model gives every component a `cancel` function. One without it behaves like one whose function returns at once. It leaves out events, a time source that fails, a shutdown without components, and waits rejected before they start, which the tests cover. A stage begins, and is asked to cancel if it is late, in one step. The property test checks that `stop` comes first.

## Properties

The [property test](../../packages/admission/tests/shutdown.property.portable.test.ts) runs random stages and steps against the class and checks these rules after every step. The tests below are in [`shutdown.portable.test.ts`](../../packages/admission/tests/shutdown.portable.test.ts) and [`shutdown-callers.portable.test.ts`](../../packages/admission/tests/shutdown-callers.portable.test.ts).

| Property              | Meaning                                                                                           | Test                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `InOrder`             | A component is asked to stop only once every call of every earlier stage has ended                | `begin in order, each once…`, `wait for a cancellation as well…` |
| `Once`                | Each component is asked to stop once, however many callers there are                              | `share one shutdown and its report`                              |
| `CancelledAfterGrace` | Nobody is asked to cancel within the grace period, and everybody still stopping is asked after it | `ask only the components that are still stopping…`               |
| `CompleteHasReport`   | The shutdown is complete exactly when it has its final report                                     | Follows from the property test                                   |
| `CompleteIsFinished`  | It is then finished with every component                                                          | Follows from the property test                                   |
| `Collected`           | The final report has every failure, including late ones                                           | `end with a report of what is left…`                             |
| `Accurate`            | The report of the callers names everything that was left at that moment                           | `end with a report of what is left…`                             |
| `ReportStands`        | That report never changes                                                                         | `end with a report of what is left…`                             |
| `SameReport`          | Every caller receives it                                                                          | `share one shutdown and its report`                              |
| `Independence`        | Interrupting a caller changes neither the shutdown nor another wait                               | `can interrupt their own wait by a signal/scope…`                |
| `Served`              | Every wait ends, even if a component never finishes                                               | `end with a report of what is left…`                             |
| `Completes`           | If nothing keeps running for ever, the shutdown completes                                         | `go on after a failure…`, `end with a report of what is left…`   |

`Served` and `Completes` assume that timers fire and that the host keeps running microtasks. Nothing in the model obliges a component to finish.

## Explored bounds

Callers join again after they leave. Every reachable state is checked within these bounds. TLC and TLX report the same numbers.

| Configuration                              | Components by stage | Callers | Distinct states | Depth |
| ------------------------------------------ | ------------------- | ------: | --------------: | ----: |
| [`Shutdown.cfg`](Shutdown.cfg)             | 2, 1                |       2 |          45,253 |    15 |
| [`Shutdown.large.cfg`](Shutdown.large.cfg) | 2, 1, 1             |       2 |         235,333 |    17 |

The large configuration uses several workers, so TLC can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                           | Broken rule                                                   | Violated property     |
| ------------------------------------------------------- | ------------------------------------------------------------- | --------------------- |
| [`dispose-anyway`](Shutdown.dispose-anyway.cfg)         | Leave later stages alone when the budgets are over            | `InOrder`             |
| [`ignore-cancel-call`](Shutdown.ignore-cancel-call.cfg) | Wait for `cancel` as well as `stop`                           | `InOrder`             |
| [`begin-again`](Shutdown.begin-again.cfg)               | Let later callers join                                        | `Once`                |
| [`start-uncancelled`](Shutdown.start-uncancelled.cfg)   | Cancel components of stages that begin after the grace period | `CancelledAfterGrace` |
| [`lose-late-failure`](Shutdown.lose-late-failure.cfg)   | Collect failures after an incomplete report                   | `Collected`           |
| [`rewrite-report`](Shutdown.rewrite-report.cfg)         | Keep an incomplete report when the shutdown completes         | `ReportStands`        |
| [`interrupt-cancels`](Shutdown.interrupt-cancels.cfg)   | Leave the shutdown alone when a caller is interrupted         | `Independence`        |
| [`tell-one`](Shutdown.tell-one.cfg)                     | Tell every caller                                             | `Served`              |
| [`halt-on-failure`](Shutdown.halt-on-failure.cfg)       | Go on after a failure                                         | `Completes`           |
| [`stop-tracking`](Shutdown.stop-tracking.cfg)           | Go on after an incomplete report                              | `Completes`           |

### The cancellation that outlives its work

`Shutdown.ignore-cancel-call.cfg` finds a component whose `stop` finishes while its `cancel` is still running, and a database that closes under it. A `cancel` that returns a promise therefore holds its stage until that settles.
