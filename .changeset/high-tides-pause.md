---
'@resiliencejs/admission': minor
---

Pause producers before a `Queue` is full. `whenReady({ weight })` waits until the queue has space for a value and intake is not paused, without reserving the space, and accepts a `signal`, `scope` and `maxWait`. `watermarks: { count: { high, low }, weight: { high, low } }` pause intake at either high mark and resume it once both levels are low, independently of `capacity`. `QueueSnapshot` and events gain `waitingForReadiness` and `intakePaused`. New events are `intake.paused`, `intake.resumed` and `readiness.*`.
