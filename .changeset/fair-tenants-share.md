---
'@resiliencejs/sync': minor
---

Limit concurrency per key with `KeyedSemaphore`. Every key has the same capacity, so one saturated tenant does not hold up the others. `run()`, `acquire()` and `tryAcquire()` take a key and an optional `weight`. A key is forgotten as soon as nobody holds it or waits for it.
