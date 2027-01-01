---
'@resiliencejs/admission': minor
'@resiliencejs/sync': minor
---

Limit how long values stay in a `Queue` with `item: { lifetime, deadline }` on `enqueue()` and `tryEnqueue()`. Expired values are never delivered, and go to `onDiscard` with the reason `expired` even if nobody uses the queue. Limit a wait with `maxWait` on `enqueue()`, `dequeue()` and `items()`, which then rejects with a `WaitExpiredError`. New events are `item.expired`, `producer.expired`, `consumer.expired` and `expiration.failed`.
