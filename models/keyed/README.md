# Keyed mutex

[`KeyedMutex.tla`](KeyedMutex.tla) models a mutex per key whose entry in a map exists only while somebody uses it. Each entry hands over its one unit as the [semaphore model](../semaphore/README.md) does. This module adds the map: which entry is current for a key, when it is reclaimed and what replaces it.

A request moves through `idle → waiting → reserved → fulfilled → holding → ended`. An `ended` task no longer uses its entry but still refers to it, because a second release or a check after a refused call can run late. By then the key can have a new entry. Successive entries of one key are its generations.

## Transitions

[KeyedMutex](../../packages/sync/src/keyed-mutex.ts) keeps the map. Each entry is a [Semaphore](../../packages/sync/src/semaphore.ts) with one unit, which reports when it has no owner, reservation or waiter left.

| Action       | Implementation behavior                                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Acquire`    | `acquire()` or `runExclusive()` finds or creates the key's semaphore, then returns a fulfilled promise or queues                                                                         |
| `TryAcquire` | `tryAcquire()` returns a permit. Contention returns `undefined` and changes nothing                                                                                                      |
| `Fulfill`    | The final interruption check passes and the promise fulfills                                                                                                                             |
| `Resume`     | The caller's continuation runs in a later microtask                                                                                                                                      |
| `Interrupt`  | A signal, cancellation or deadline ends a pending request. Its grant goes to the next waiter, or the key is forgotten in the same turn                                                   |
| `Release`    | The first `release()` or disposal. The key goes to the next waiter or is forgotten in the same turn                                                                                      |
| `Cleanup`    | A later `release()`, which does nothing, or `#forgetIfIdle` after a refused call, which removes only its own semaphore. The model lets it run at any later time, so it covers more cases |
| `Close`      | `close()` rejects the waiters and reclaims the reservations of every key. Owners keep their permits, and their keys stay until release                                                   |

The model leaves out interruption reasons and calls refused before they start. A refused call takes nothing, but its check can still find a replacement, which `Cleanup` covers. Until that check, abort listeners that the call runs can see its key in the map with nobody using it, so `NoIdleKey` holds between turns and not inside one.

## Properties

The [property tests](../../packages/sync/tests/keyed-mutex.property.portable.test.ts) replay random requests for three keys, interruptions, releases and closure against a transcription of these rules that keeps no map, with microtasks run between any two actions. After every action they release every old permit again, compare `size` with the keys in use and try to acquire every key. A second property overlaps callbacks that fail or are interrupted while the owner of another key never releases it.

| Property           | Meaning                                                                    | Test                                                           |
| ------------------ | -------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `Exclusion`        | At most one caller is admitted to a key, whatever entries it has had       | Owners never share a key                                       |
| `KeyKept`          | A key keeps its entry through ownership, reservation and waiting           | A key in use cannot be acquired                                |
| `NoIdleKey`        | A key is reclaimed in the turn that ends its last use                      | `size` equals the number of keys in use after every action     |
| `NoStrandedWaiter` | A caller waits only while another is admitted to the same key              | The outcome of every request, once owners release              |
| `ArrivalOrder`     | Nobody is admitted to a key ahead of an earlier caller that keeps waiting  | The outcome of every request, and the start order of callbacks |
| `OwnershipKept`    | Only release ends ownership, even after closure                            | An owner's first release returns true                          |
| `Served`           | Every wait ends unless its own key is stuck. Other keys make no difference | Every wait ends, also while another key is stuck               |

`Served` assumes that the host keeps running microtasks and that every owner of that key eventually releases it. Each modeled task holds or requests one key at a time, so the model does not cover callers that take several keys. They can deadlock unless they take them in a consistent order, which the documentation requires.

## Explored bounds

Tasks request again after they finish, so waits face endless competition. The owners of one key need never release it. Every reachable state is checked within these bounds.

| Configuration                                  | Tasks | Keys | Distinct states | Depth |
| ---------------------------------------------- | ----: | ---: | --------------: | ----: |
| [`KeyedMutex.cfg`](KeyedMutex.cfg)             |     3 |    2 |           8,926 |    16 |
| [`KeyedMutex.large.cfg`](KeyedMutex.large.cfg) |     4 |    2 |         284,088 |    21 |

The large configuration uses several workers, so TLC can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample.

| Configuration                                                 | Broken rule                                      | Violated property |
| ------------------------------------------------------------- | ------------------------------------------------ | ----------------- |
| [`remove-replacement`](KeyedMutex.remove-replacement.cfg)     | A late cleanup removes only its own entry        | `Exclusion`       |
| [`ignore-reserved`](KeyedMutex.ignore-reserved.cfg)           | Keep a key that is reserved for the next caller  | `Exclusion`       |
| [`ignore-owner`](KeyedMutex.ignore-owner.cfg)                 | Keep an owned key when its last waiter leaves    | `Exclusion`       |
| [`leak-grant`](KeyedMutex.leak-grant.cfg)                     | Reclaim a key when its last grant is interrupted | `NoIdleKey`       |
| [`close-keeps-reserved`](KeyedMutex.close-keeps-reserved.cfg) | Reclaim keys that were only reserved at closure  | `NoIdleKey`       |
| [`newest-first`](KeyedMutex.newest-first.cfg)                 | Admit the oldest waiter                          | `ArrivalOrder`    |
| [`share-entry`](KeyedMutex.share-entry.cfg)                   | Give every key its own entry                     | `Served`          |

[`replaced`](KeyedMutex.replaced.cfg) breaks nothing. Its violation shows that a cleanup can find a replacement.

### The removed replacement

`KeyedMutex.remove-replacement.cfg` finds two owners of one key in six states. The late cleanup for `a` removes the entry that `b` holds, so the next caller creates a third.

| Step                     | `a`         | `b`         | Current entry |
| ------------------------ | ----------- | ----------- | ------------- |
| Start                    | `idle`      | `idle`      | none          |
| `a` acquires immediately | `holding`   | `idle`      | first         |
| `a` releases             | `ended`     | `idle`      | none          |
| `b` acquires             | `ended`     | `fulfilled` | second        |
| `a`'s cleanup runs late  | `idle`      | `fulfilled` | none          |
| `a` acquires             | `fulfilled` | `fulfilled` | third         |

### Regression tests

The [keyed mutex tests](../../packages/sync/tests/keyed-mutex.portable.test.ts) replay every broken rule. They reach the removed replacement in two ways. A previous owner releases again after the key was recreated, and an abort listener frees and retakes the key while a call that it interrupts is starting.
