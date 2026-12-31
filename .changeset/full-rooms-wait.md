---
'@resiliencejs/admission': minor
'@resiliencejs/sync': minor
---

Bound a `Queue` with `capacity`, by number of values, their total `weight` or both. `enqueue()` then waits for space in arrival order, and `tryEnqueue()` returns `{ kind: 'full' }`. Limit waiting callers with `waiters`. Any more reject with a `WaiterLimitError`. Snapshots and events add `bufferedWeight` and `waitingProducers`.
