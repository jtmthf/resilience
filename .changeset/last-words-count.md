---
'@resiliencejs/cancellation': minor
'@resiliencejs/execution': minor
'@resiliencejs/policies': minor
'@resiliencejs/core': minor
---

Read the last outcome of a retry or poll that ran out of time. The timeout's error is now a `RepetitionTimeoutError` with `lastOutcome` if any call had completed. `DeadlineExceededError.is` still recognizes it, but it is no longer the same object as `signal.reason`. The `DeadlineExceededError` constructor accepts `ErrorOptions`.
