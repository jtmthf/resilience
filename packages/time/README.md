# @resiliencejs/time

Measure elapsed time, set deadlines and test delays without waiting for a real timer.

```js
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'

const clock = createVirtualClock()
const delay = Duration.parse('250ms')
const pending = clock.sleep(delay)
clock.advanceBy(delay)
await pending
```

Use a monotonic clock for elapsed time and a wall clock for calendar timestamps.
For real time, import `systemTimeSource` from `@resiliencejs/time/system`. It implements
`Clock`, `Timer` and `Sleeper`, just like the virtual clock. You can also import
`systemClock`, `systemTimer` or `systemSleeper` separately.

- `schedule(duration, callback)` returns a one-shot handle with a `cancel()` method.
- `sleep(duration, signal?)` rejects with the original reason if the signal aborts first.

See the [virtual clock contract](https://github.com/jtmthf/resilience/blob/main/packages/time/src/virtual-clock.ts) for asynchronous advances and execution limits.
