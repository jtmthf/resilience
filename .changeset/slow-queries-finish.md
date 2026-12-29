---
'@resiliencejs/sync': minor
---

Use `TaskGroup.track` to follow an operation started with `@resiliencejs/execution`. Its promise settles with the outcome, while the group waits for quiescence. An operation that times out therefore cancels its siblings at once, but the group finishes only after its work stops.
