---
'@resiliencejs/admission': minor
'@resiliencejs/sync': minor
---

Finish or abandon a `Queue`. `close()` refuses new values and lets consumers take the rest, while `dispose()` ends every wait and passes each remaining value to `onDiscard` once. Iterate with `for await`, or with `items()` for a loop that can be interrupted. Loops end once a closed queue is empty.
