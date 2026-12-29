# Singleflight

[`Singleflight.tla`](Singleflight.tla) models callers that share one flight per key. It covers who waits for a flight, what happens to work that everyone has left and which flight is current for a key. Successive flights of one key are its generations.

A caller moves through `idle → joined → idle`, or `idle → queued → joined → idle` when it arrives behind an abandoned flight. A flight moves through `free → reserved → running → done → free`. Work that has finished is `done` while a late cleanup for it can still run, and by then the key can have a new flight. To bound the model, the next flight to finish ends that chance.

[ADR 0026](../../docs/adr/0026-retain-cancelled-flights-until-work-finishes.md) decides what the last departure does. `Abandons` selects between two protocols that share every other rule.

- `FALSE` is the earlier protocol: the work continues undisturbed, so later callers can still join it.
- `TRUE` is what [Singleflight](../../packages/sync/src/singleflight.ts) does. The last departure requests cancellation. The flight keeps its key until the work finishes, and later callers wait for a fresh one.

## Transitions

| Action      | Implementation behavior                                                                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Run`       | `run()` joins the active current flight, reserves the key for a new one, or queues behind abandoned work                                                                                                                                   |
| `Invoke`    | `#start` or `#replaceAbandoned` calls the work in the same turn. The model separates it from `Run` because the work can use the key before it returns                                                                                      |
| `Interrupt` | A signal, cancellation or deadline ends one caller's wait. Removing a queued caller touches no flight. The last joined departure abandons the flight and requests cancellation                                                             |
| `Finish`    | `#finish` runs in the microtask after the work's promise settles. For active work it frees the key before serving callers. For abandoned work it keeps the key while checking queued waits, then starts one fresh flight for the survivors |
| `Cleanup`   | A cleanup that runs after the key was freed. `#finish` runs once per flight and frees the key first, and `#retire` removes only its own flight. The model allows a late cleanup so that a later change cannot add a bad one                |

The model leaves out results, errors, interruption reasons, closure and calls refused before they start. Before `#finish` serves the callers of active work, it looks for waits whose deadline has passed, which can run abort listeners that call `run()` again. `Finish` is one action, so the model leaves out that gap. The key is already free by then, so such a call starts a fresh flight, which a portable test checks. Abandoned work checks its queued waits while the key still belongs to it, so a listener that calls `run()` queues behind it and joins the fresh flight. Success and failure are one action because both free the key and serve every caller.

## Properties

The [property test](../../packages/sync/tests/singleflight.property.portable.test.ts) replays random calls for three keys, interruptions, successes, failures and abandonment against a transcription of the `TRUE` rules that keeps no map, with microtasks run between any two actions. After every action it compares which work has started, which signals have aborted and the public snapshots. The [portable tests](../../packages/sync/tests/singleflight.portable.test.ts) replay the counterexamples.

| Property           | Meaning                                                                          | Test                                                                                            |
| ------------------ | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `NoOverlap`        | Work for one key never overlaps, whatever flights it has had                     | The work that has started after every action, and `reserves the key before the work can use it` |
| `KeyKept`          | A key keeps its flight until the work finishes, even if every caller has left    | `keeps the key until the work finishes, then starts a fresh flight for later callers`           |
| `NoFinishedFlight` | A key is freed in the turn that finishes its work, so nobody joins finished work | `starts a fresh flight for a listener that runs as the last one finishes`                       |
| `NoStrandedCaller` | A joined caller shares outstanding work for its own key                          | The outcome of every call, compared by reference                                                |
| `Undisturbed`      | Work is never asked to stop while anyone waits for it                            | `interrupts only the wait of the caller who leaves`, and every signal after every action        |
| `AbandonedStops`   | Work that nobody waits for has been asked to stop. Holds only with `Abandons`    | `keeps uncooperative work exclusive across repeated interruption of queued callers`             |
| `Served`           | Every wait ends unless its own key is stuck. Other keys make no difference       | Every wait ends once its work does, and `runs different keys independently`                     |

`Served` assumes that the host keeps running microtasks and that the work of that key eventually finishes, even if it ignores cancellation. Work that waits for its own key breaks this assumption, so it is unsupported. Each modeled caller waits for one key at a time and is not itself the work of another, so the model does not cover work that waits for other keys.

## Explored bounds

Callers call again after they finish. The work of one key need never finish. Every reachable state is checked within these bounds.

| Configuration                                        | `Abandons` | Callers | Keys | Distinct states | Depth |
| ---------------------------------------------------- | ---------- | ------: | ---: | --------------: | ----: |
| [`Singleflight.shared.cfg`](Singleflight.shared.cfg) | `FALSE`    |       3 |    2 |           2,335 |    14 |
| [`Singleflight.cfg`](Singleflight.cfg)               | `TRUE`     |       3 |    2 |          19,929 |    24 |
| [`Singleflight.large.cfg`](Singleflight.large.cfg)   | `TRUE`     |       4 |    2 |          65,625 |    25 |

The large configuration uses several workers, so TLC can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                               | Broken rule                                              | Violated property  |
| ----------------------------------------------------------- | -------------------------------------------------------- | ------------------ |
| [`invoke-first`](Singleflight.invoke-first.cfg)             | Reserve the key before invoking the work                 | `NoOverlap`        |
| [`free-abandoned`](Singleflight.free-abandoned.cfg)         | Keep the key when the last caller leaves                 | `NoOverlap`        |
| [`remove-replacement`](Singleflight.remove-replacement.cfg) | A late cleanup removes only its own flight               | `NoOverlap`        |
| [`keep-finished`](Singleflight.keep-finished.cfg)           | Free the key when the work finishes                      | `NoFinishedFlight` |
| [`leaver-cancels`](Singleflight.leaver-cancels.cfg)         | Only the last departure concerns the work                | `Undisturbed`      |
| [`inherit-abandoned`](Singleflight.inherit-abandoned.cfg)   | Wait for a fresh flight behind abandoned work            | `Undisturbed`      |
| [`serve-one`](Singleflight.serve-one.cfg)                   | Serve every caller of the flight                         | `Served`           |
| [`strand-queued`](Singleflight.strand-queued.cfg)           | Start a fresh flight for callers behind an abandoned one | `Served`           |
| [`share-entry`](Singleflight.share-entry.cfg)               | Give every key its own flight                            | `Served`           |

[`replaced`](Singleflight.replaced.cfg) breaks nothing. Its violation shows that a cleanup can find a replacement.

### The freed key

`Singleflight.free-abandoned.cfg` finds two outstanding executions for one key in four states. This is the duplicate that ADR 0026 rules out.

| Step                         | Caller `a` | First flight | Second flight | Current flight |
| ---------------------------- | ---------- | ------------ | ------------- | -------------- |
| Start                        | `idle`     | `free`       | `free`        | none           |
| `a` calls                    | `joined`   | `reserved`   | `free`        | first          |
| `a` leaves and frees the key | `idle`     | `reserved`   | `free`        | none           |
| `a` calls again              | `joined`   | `reserved`   | `reserved`    | second         |

### Regression tests

The portable tests replay every broken rule. `inherit-abandoned` is covered by `keeps the key until the work finishes, then starts a fresh flight for later callers` and `never shares an abandoned error or cancellation with a fresh flight`; `strand-queued` by `runs the first surviving queued caller work for the fresh flight`; and `remove-replacement` by `keeps a replacement started while an abandoned flight finishes` and `starts a fresh flight for a listener that runs as the last one finishes`.
