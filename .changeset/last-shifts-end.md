---
'@resiliencejs/admission': minor
---

Stop intake and wait for a changing set of workers with `DrainController`. `tryRegister()` returns a `Registration` that each participant releases once its work and cleanup have finished. `drain()` refuses new participants and fulfills as `drained` once none are left, or as `resumed` if `resume()` comes first. Participants that are left then count towards the next drain. `close()` refuses new ones for good. Interrupting one wait for a drain changes nothing else. Read the state with `snapshot()` or follow transitions with `onEvent`.
