---
'@resiliencejs/admission': minor
---

Set `order.ageByOneEvery` to raise the priorities of values in a `Queue` while they wait, so that a steady stream of urgent ones cannot hold back the others forever. The new `evict-lowest` overflow strategy lets a value replace lower priorities in a full queue. `@resiliencejs/time` is now a peer dependency.
