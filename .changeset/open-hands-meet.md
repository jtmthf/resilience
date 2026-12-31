---
'@resiliencejs/admission': minor
---

Give a `Queue` a `capacity` of `{ count: 0 }` to hand each value straight from a producer to a consumer. `enqueue()` then resolves once a consumer has the value, and immediate calls succeed only if a peer waits. Such a queue requires `waiters.producers`.
