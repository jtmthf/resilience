---
'@resiliencejs/neverthrow': minor
---

Run a policy or pipeline over work that returns a neverthrow `Result` with `executeResult`. Policies treat an `err` as a failure, the caller says which ones are retryable, and running out of attempts or time returns a typed `err` with the last one received.
