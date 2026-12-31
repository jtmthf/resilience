---
'@resiliencejs/admission': minor
---

Choose with `overflow` what a full `Queue` does with a value that would have to wait. `'reject'` leaves it with its producer, and `enqueue()` fails with a `QueueFullError`. `'discard-incoming'` and `'evict-oldest'` pass values to `onDiscard` with the reason `'overflow'`. A function can decide for each value and evict any of the buffered ones. Enqueuing can now report `{ kind: 'discarded' }`.
