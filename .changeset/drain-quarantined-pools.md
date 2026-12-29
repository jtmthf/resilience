---
'@resiliencejs/sync': minor
---

Drain a `ResourcePool` with `close(options?)` or `await using`. Closure rejects queued and new callers immediately, aborts running factories, destroys idle and returned resources, and waits for all tracked work. A signal or scope interrupts only that close wait. Lifecycle failures reach `onDiagnostic`, and outstanding shutdown failures reject `close()` once draining finishes without changing callback or release outcomes.

Quarantined destruction slots expose `quarantined`, `usableCapacity` and `destructionFailures` records with failure and resource identity. Confirm independent destruction with `reconcile(failure)` to restore a slot once; quarantine ends at pool closure. `destructionFailures` now returns `DestructionFailure<T>` records (`error` and `value`) instead of bare error reasons.
