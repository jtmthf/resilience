---
'@resiliencejs/sync': minor
---

A task group reports every independent child failure in an `AggregateError`, without the cancellations that the first failure caused. Set `failureMode: 'collect'` to let siblings continue. Declare a `TaskGroup` with `await using` to cancel and drain its children at the end of a block.
