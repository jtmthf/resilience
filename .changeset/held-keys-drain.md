---
'@resiliencejs/sync': minor
---

Keep a `Singleflight` key reserved when its last caller leaves. The abandoned work is cancelled, later callers wait independently for a fresh flight, and `close()` or asynchronous disposal rejects waiting callers, cancels active work and drains. Read `size`, `pending` and `closed` snapshots.
