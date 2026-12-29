# Keyed semaphore

[`KeyedSemaphore.tla`](KeyedSemaphore.tla) models a semaphore per key whose entry in a map exists only while somebody uses it. Every key has the same capacity, and one unit makes it a mutex. Each entry hands over its units as the [semaphore model](../semaphore/README.md) does. This module adds the map: which entry is current for a key, when it is reclaimed and what replaces it.

A request moves through `idle → waiting → reserved → fulfilled → holding → ended`. An `ended` task no longer uses its entry but still refers to it, because a second release or a check after a refused call can run late. By then the key can have a new entry. Successive entries of one key are its generations.

## Transitions

[KeyedSemaphore](../../packages/sync/src/keyed-semaphore.ts) keeps the map, and [KeyedMutex](../../packages/sync/src/keyed-mutex.ts) wraps one with a capacity of one. Each entry is a [Semaphore](../../packages/sync/src/semaphore.ts), which reports when it has no owner, reservation or waiter left.

| Action       | Implementation behavior                                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Acquire`    | `acquire()` or `run()` finds or creates the key's semaphore, then returns a fulfilled promise or queues                                                                                  |
| `TryAcquire` | `tryAcquire()` returns a permit. Contention returns `undefined` and changes nothing                                                                                                      |
| `Fulfill`    | The final interruption check passes and the promise fulfills                                                                                                                             |
| `Resume`     | The caller's continuation runs in a later microtask                                                                                                                                      |
| `Interrupt`  | A signal, cancellation or deadline ends a pending request. The waiters that now fit are granted capacity, or the key is forgotten in the same turn if nobody else uses it                |
| `Release`    | The first `release()` or disposal. The waiters that now fit are granted capacity, or the key is forgotten in the same turn if nobody else uses it                                        |
| `Cleanup`    | A later `release()`, which does nothing, or `#forgetIfIdle` after a refused call, which removes only its own semaphore. The model lets it run at any later time, so it covers more cases |
| `Close`      | `close()` rejects the waiters and reclaims the reservations of every key. Owners keep their permits, and their keys stay until release                                                   |

The model leaves out interruption reasons and calls refused before they start. A refused call takes nothing, but its check can still find a replacement, which `Cleanup` covers. Until that check, abort listeners that the call runs can see its key in the map with nobody using it, so `NoIdleKey` holds between turns and not inside one.

## Properties

The [property tests](../../packages/sync/tests/keyed-semaphore.property.portable.test.ts) replay random requests for three keys, with one unit per key and with weights, interruptions, releases and closure against a transcription of these rules that keeps no map, with microtasks run between any two actions. After every action they release every old permit again, compare `size` with the keys in use and try to acquire exactly what is free of every key and one unit more. A [second property](../../packages/sync/tests/keyed-mutex.property.portable.test.ts) overlaps mutex callbacks that fail or are interrupted while the owner of another key never releases it.

| Property         | Meaning                                                                              | Test                                                           |
| ---------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `WithinCapacity` | The callers admitted to a key fit its capacity together, whatever entries it has had | No more than the free capacity of a key can be acquired        |
| `KeyKept`        | A key keeps its entry through ownership, reservation and waiting                     | Exactly the free capacity of a key in use can be acquired      |
| `NoIdleKey`      | A key is reclaimed in the turn that ends its last use                                | `size` equals the number of keys in use after every action     |
| `NoStrandedHead` | The first caller waits only while those admitted to its key leave too little for it  | The outcome of every request, once owners release              |
| `ArrivalOrder`   | Nobody is admitted to a key ahead of an earlier caller that keeps waiting            | The outcome of every request, and the start order of callbacks |
| `OwnershipKept`  | Only release ends ownership, even after closure                                      | An owner's first release returns true                          |
| `Served`         | Every wait ends unless its own key is stuck. Other keys make no difference           | Every wait ends, also while another key is stuck               |

`Served` assumes that the host keeps running microtasks and that every owner of that key eventually releases it. Each modeled task holds or requests one key at a time, so the model does not cover callers that take several keys. They can deadlock unless they take them in a consistent order, which the documentation requires.

## Explored bounds

Tasks request again after they finish, so waits face endless competition. The owners of one key need never release it. Every reachable state is checked within these bounds.

| Configuration                                          | Tasks | Keys | Capacity | Weights | Distinct states | Depth |
| ------------------------------------------------------ | ----: | ---: | -------: | ------- | --------------: | ----: |
| [`KeyedSemaphore.cfg`](KeyedSemaphore.cfg)             |     3 |    2 |        2 | 1, 2    |          30,616 |    16 |
| [`KeyedSemaphore.mutex.cfg`](KeyedSemaphore.mutex.cfg) |     3 |    2 |        1 | 1       |           8,926 |    16 |
| [`KeyedSemaphore.large.cfg`](KeyedSemaphore.large.cfg) |     4 |    2 |        2 | 1, 2    |       1,335,704 |    21 |

The large configuration uses several workers, so TLC can report a slightly different depth.

## Broken rules

Each configuration breaks one rule and must produce a counterexample. All but `sole-owner` give each key one unit. The [semaphore model](../semaphore/README.md#broken-rules) breaks the rules for weights.

| Configuration                                                     | Broken rule                                      | Violated property |
| ----------------------------------------------------------------- | ------------------------------------------------ | ----------------- |
| [`remove-replacement`](KeyedSemaphore.remove-replacement.cfg)     | A late cleanup removes only its own entry        | `WithinCapacity`  |
| [`ignore-reserved`](KeyedSemaphore.ignore-reserved.cfg)           | Keep a key that is reserved for the next caller  | `WithinCapacity`  |
| [`ignore-owner`](KeyedSemaphore.ignore-owner.cfg)                 | Keep an owned key when its last waiter leaves    | `WithinCapacity`  |
| [`sole-owner`](KeyedSemaphore.sole-owner.cfg)                     | Keep a key when one of its owners releases       | `WithinCapacity`  |
| [`leak-grant`](KeyedSemaphore.leak-grant.cfg)                     | Reclaim a key when its last grant is interrupted | `NoIdleKey`       |
| [`close-keeps-reserved`](KeyedSemaphore.close-keeps-reserved.cfg) | Reclaim keys that were only reserved at closure  | `NoIdleKey`       |
| [`newest-first`](KeyedSemaphore.newest-first.cfg)                 | Admit the oldest waiter                          | `ArrivalOrder`    |
| [`share-entry`](KeyedSemaphore.share-entry.cfg)                   | Give every key its own entry                     | `Served`          |

[`replaced`](KeyedSemaphore.replaced.cfg) breaks nothing. Its violation shows that a cleanup can find a replacement.

### The removed replacement

`KeyedSemaphore.remove-replacement.cfg` finds two owners of one key in six states. The late cleanup for `a` removes the entry that `b` holds, so the next caller creates a third.

| Step                     | `a`         | `b`         | Current entry |
| ------------------------ | ----------- | ----------- | ------------- |
| Start                    | `idle`      | `idle`      | none          |
| `a` acquires immediately | `holding`   | `idle`      | first         |
| `a` releases             | `ended`     | `idle`      | none          |
| `b` acquires             | `ended`     | `fulfilled` | second        |
| `a`'s cleanup runs late  | `idle`      | `fulfilled` | none          |
| `a` acquires             | `fulfilled` | `fulfilled` | third         |

### Regression tests

The [keyed semaphore](../../packages/sync/tests/keyed-semaphore.portable.test.ts) and [keyed mutex](../../packages/sync/tests/keyed-mutex.portable.test.ts) tests replay every broken rule. They reach the removed replacement in two ways. A previous owner releases again after the key was recreated, and an abort listener frees and retakes the key while a call that it interrupts is starting.
