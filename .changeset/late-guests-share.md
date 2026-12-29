---
'@resiliencejs/sync': minor
---

Interrupt `ResourcePool` acquisitions with a signal or scope. Factories receive a signal that aborts when their caller leaves, and late resources go to the next caller. Inspect a pool through constant-time snapshots such as `size`, `idle` and `pending`, and stop lending with `close()`.
