# Gate

[`Gate.tla`](Gate.tla) models weighted first-in, first-out admission with limits on how many requests wait and how much they weigh. The handoff is that of the [semaphore](../semaphore/README.md): capacity is reserved for a selected request and can be taken back until its promise fulfills. The gate keeps its own line, because it selects a request [before it takes capacity](../../docs/adr/0032-select-admissions-before-semaphore-acquisition.md). It adds refusals, and a request that decides to wait and then has to look again.

A request moves through `idle → joining → waiting → reserved → fulfilled → holding → released`. Following a deadline reads the clock of the caller, which can use the gate. `joining` is that gap between the first look and the place in line.

## Transitions

[Gate](../../packages/admission/src/gate.ts) implements every transition. Selection runs in the same turn as the release or interruption that calls for it.

| Action       | Implementation behavior                                                                              |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| `Acquire`    | `acquire()` admits or refuses the request at once, or goes on to wait                                |
| `TryAcquire` | `tryAcquire()` returns a permit. A refusal changes nothing                                           |
| `Join`       | The gate looks at the request again and interrupts it, admits it, refuses it or puts it in line      |
| `Expire`     | A deadline or `maxWait` passes before its timer fires                                                |
| `Interrupt`  | A signal, cancellation, deadline or `maxWait` ends a pending request                                 |
| `Fulfill`    | The last check for an interruption in the next microtask, after which ownership transfers            |
| `Resume`     | The caller's continuation runs in a later microtask                                                  |
| `Release`    | The first `release()`                                                                                |
| `Forget`     | The caller drops the permit. A second `release()` before that changes nothing                        |
| `Close`      | `close()` interrupts requests whose time had run out, refuses the others and takes back reservations |

The model leaves out argument validation, weights that can never fit, events and requests rejected before they start, because none of them changes capacity or the line. It counts an expired `maxWait` as an interruption. They differ only in what the caller receives, which the tests check. A fixed concurrency is enough until the gate can be resized. `Close` is one step here. In the code, interrupting overdue requests can run listeners that use the gate. It already counts as closed then and selects nobody, which a test with such a listener covers.

## Properties

The [property test](../../packages/admission/tests/gate.property.portable.test.ts) replays random requests, interruptions, late deadlines, releases and closure against a direct transcription of the rules, with microtasks run between any two actions. After every action it compares every number of the snapshot, and at the end the outcome of every request. Those cover all properties below except the second look, which the tests in [`gate-interruption.portable.test.ts`](../../packages/admission/tests/gate-interruption.portable.test.ts) replay with a clock that uses the gate.

| Property           | Meaning                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------- |
| `Conserved`        | Used capacity equals the weight reserved and owned                                           |
| `Bounded`          | The line stays within both limits                                                            |
| `NoStrandedHead`   | The first request in line needs more than the available capacity                             |
| `ClosedIsFinal`    | Nobody waits for or is about to receive capacity of a closed gate                            |
| `ArrivalOrder`     | A request gets capacity only once everyone ahead has left the line                           |
| `OwnershipKept`    | Only a release ends ownership                                                                |
| `InterruptionWins` | A request whose time ran out before the gate decided is interrupted, even if timers are late |
| `Served`           | Every request ends in ownership, a refusal or an interruption                                |

`Served` assumes that the host keeps running microtasks and every owner eventually releases. Every weight in line fits an idle gate, so it needs no assumption about capacity.

## Explored bounds

Callers ask again after they finish. Every reachable state is checked within these bounds. TLC and TLX report the same numbers.

| Configuration                      | Callers | Concurrency | Weights | Waiting count, weight | Distinct states | Depth |
| ---------------------------------- | ------: | ----------: | ------- | --------------------- | --------------: | ----: |
| [`Gate.cfg`](Gate.cfg)             |       3 |           2 | 1–2     | 2, 3                  |           6,582 |    13 |
| [`Gate.large.cfg`](Gate.large.cfg) |       4 |           3 | 1–3     | 2, 4                  |         336,263 |    19 |

The large configuration uses several workers, so the checkers can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                                                                                                                     | Broken rule                                        | Violated property                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------- |
| [`barge`](Gate.barge.cfg), [`barge-served`](Gate.barge-served.cfg)                                                                                | Make new requests wait behind those in line        | `ArrivalOrder`, `Served`                     |
| [`ignore-count`](Gate.ignore-count.cfg), [`ignore-weight`](Gate.ignore-weight.cfg)                                                                | Refuse a request that would exceed a limit         | `Bounded`                                    |
| [`join-blindly`](Gate.join-blindly.cfg), [`join-blindly-full`](Gate.join-blindly-full.cfg), [`join-blindly-closed`](Gate.join-blindly-closed.cfg) | Look again before joining the line                 | `NoStrandedHead`, `Bounded`, `ClosedIsFinal` |
| [`join-late`](Gate.join-late.cfg)                                                                                                                 | Check for a passed deadline before the second look | `InterruptionWins`                           |
| [`strand-next`](Gate.strand-next.cfg)                                                                                                             | Reconsider the line when a waiting request leaves  | `NoStrandedHead`                             |
| [`lose-grant`](Gate.lose-grant.cfg)                                                                                                               | Return reserved capacity on interruption           | `Conserved`                                  |
| [`release-twice`](Gate.release-twice.cfg)                                                                                                         | Count only the first release                       | `Conserved`                                  |
| [`revoke-owner`](Gate.revoke-owner.cfg)                                                                                                           | Leave a fulfilled request alone                    | `OwnershipKept`                              |
| [`ignore-overdue`](Gate.ignore-overdue.cfg)                                                                                                       | Check for a passed deadline before the transfer    | `InterruptionWins`                           |
| [`close-overdue`](Gate.close-overdue.cfg)                                                                                                         | Apply passed deadlines before closing              | `InterruptionWins`                           |
| [`close-keeps-grants`](Gate.close-keeps-grants.cfg)                                                                                               | Take back reservations on closure                  | `ClosedIsFinal`                              |

[`full`](Gate.full.cfg) breaks nothing. Its violation shows that requests are refused because too many wait.
