---
'@resiliencejs/admission': minor
'@resiliencejs/sync': minor
---

Pass values from producers to consumers with `Queue` from the new `@resiliencejs/admission`. Values leave in order, each to one consumer. `enqueue()` and `dequeue()` can be interrupted, while `tryEnqueue()` and `tryDequeue()` act at once and tell an empty queue from a queued `undefined`. Read counts with `snapshot()` or follow transitions with `onEvent`.
