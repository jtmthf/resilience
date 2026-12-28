---
'@resiliencejs/sync': minor
---

Wake one waiter per `set()` with `new AsyncSignal({ autoReset: true })`. An interrupted wait passes the indication to the next waiter or leaves it for a later wait.
