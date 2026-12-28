---
'@resiliencejs/sync': minor
---

Share state between readers and exclusive writers with `ReadWriteLock`. `read()` and `write()` hold the lock until their work settles, and each mode has a waiting and an immediate acquisition. Consecutive readers proceed together, and new readers wait behind a queued writer.
