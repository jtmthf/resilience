---
'@resiliencejs/cancellation': patch
'@resiliencejs/execution': patch
'@resiliencejs/policies': patch
'@resiliencejs/time': patch
---

Spend less time and memory on each operation, above all on operations that use `start()`, a timeout, an external signal, a parent or observers. Finished operations no longer stay in memory until a full garbage collection.

The `operationId`, `quiescence` and `outstandingWork` of a handle and the `requiresSemantics` of a pipeline are now inherited getters. Reading and destructuring them works as before, but spreading a handle or pipeline into another object no longer copies them.

With observers, a `retry` or `fallback` that passes on the outcome it received now settles a few microtasks sooner, as it already did without them. Its `policy.exited` event can therefore come before a cancellation requested at nearly the same moment, and the operation can succeed where it was cancelled before.
