---
'@resiliencejs/sync': minor
---

Protect shared state with `Mutex`. `runExclusive()` holds the lock until its work settles, `acquire()` waits for a permit in arrival order and `tryAcquire()` returns `undefined` on contention.
