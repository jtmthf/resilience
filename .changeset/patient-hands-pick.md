---
'@resiliencejs/admission': minor
---

Set `order.schedule` to choose each value that leaves a `Queue` yourself. The function sees every value and one instant, and can select a value, wait for the queue to change or ask to decide again later. Snapshots and events have a new `failed` field, for a function that fails when no call could be told. `onEvent` can receive the new types `scheduler.failed` and `consumer.failed`.
