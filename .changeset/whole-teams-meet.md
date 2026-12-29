---
'@resiliencejs/sync': minor
---

Release a fixed number of participants together, round after round, with `Barrier`. An interrupted participant keeps its reason and breaks the round, and its peers and later arrivals reject with a `BrokenBarrierError` that has that reason as its `cause`. `reset()` opens a fresh round, and `close()` ends the barrier for good.
