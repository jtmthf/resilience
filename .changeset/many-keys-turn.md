---
'@resiliencejs/sync': minor
---

Protect independent resources with `KeyedMutex`. `runExclusive()`, `acquire()` and `tryAcquire()` take a key, so callers wait only for others that use the same key. A key is forgotten as soon as nobody holds it or waits for it.
