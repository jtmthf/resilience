---
'@resiliencejs/sync': minor
---

Wait for semaphore permits in arrival order. `acquire()` and `run()` accept `WaitOptions`. Interrupting a wait passes any reserved permit to the next caller, and closing rejects waiting callers with `ClosedError`.
