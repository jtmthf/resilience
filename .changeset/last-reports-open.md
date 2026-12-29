---
'@resiliencejs/sync': minor
---

Wait for a fixed number of completion reports with `CountdownLatch`. The last `countDown()` opens it permanently, including for later callers. Interrupting a `wait()` leaves the count unchanged. Closing the latch before it opens rejects pending and future waits.
