---
'@resiliencejs/admission': minor
'@resiliencejs/sync': patch
---

Limit what runs and what waits with `Gate`. `tryAcquire()` answers at once and `acquire()` waits its turn in arrival order. Both return `{ kind: 'admitted', permit }` or `{ kind: 'rejected', reason }`, where the reason is `capacity`, `queue-full`, `weight-exceeded`, `wait-expired` or `closed`. Requests weigh 1 by default. `maxWaiting` bounds how many wait and how much they weigh, and `maxWait` how long one does. Interrupting a request rejects with the original reason. `close()` refuses waiting and later requests and leaves permits valid. Read the state with `snapshot()` or follow decisions with `onEvent`.
