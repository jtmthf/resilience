# @resilience/schedule

Reusable schedules and the synchronous random sources they draw from. The package's only peer is
`@resilience/time`, and both entry points type-check with ECMAScript declarations alone.

## Schedules

A `Schedule` decides whether a recurrence is permitted and how long to wait. It never waits or
runs work itself. Each `driver()` call begins an independent traversal, so concurrent operations
can share one definition.

```ts
import { fixed } from '@resilience/schedule'
import { Duration } from '@resilience/time'

const everySecond = fixed(Duration.seconds(1))
const driver = everySecond.driver()
const decision = driver.next('any input')
if (decision.type === 'continue') console.log(`Wait ${decision.delay.toString()}`)
```

- `fixed(delay)` permits every recurrence after the same delay, which may be zero.
- `immediate()` permits every recurrence with zero delay.
- `linear`, `exponential` and `fibonacci` space recurrences by growing delays. See
  [Backoff](#backoff).
- `jittered(schedule, jitter)` randomly varies the delays of another schedule. See [Jitter](#jitter).
- `createSchedule(initialize, step)` defines a custom schedule.

Drivers read the system clock and `systemRandom` unless given `driver({ time, random })`. In tests,
pass a virtual clock from `@resilience/time/testing` and a source from `@resilience/schedule/testing`.

### Composing schedules

Each method returns a new schedule. This example permits up to three recurrences after the initial
operation. It stops sooner if the input differs from `'retry'` or the next wait would reach the
ten-second budget.

```ts
import { fixed, proportionalJitter } from '@resilience/schedule'
import { Duration } from '@resilience/time'

const schedule = fixed(Duration.seconds(1))
  .delay(Duration.milliseconds(100))
  .jittered(proportionalJitter(0.2))
  .cap(Duration.seconds(1))
  .limit(3)
  .limitElapsed(Duration.seconds(10))
  .while<string>(({ input }) => input === 'retry')
```

- `delay(extra)` adds to each permitted delay. `mapDelay(transform)` takes a synchronous function
  from Duration to Duration. A later transformation can increase a capped delay, so place `cap`
  after jitter and other transformations to enforce a final maximum.
- `limit(n)` accepts a non-negative safe integer. Zero skips the wrapped schedule entirely.
- `limitElapsed(budget)` measures from driver creation and stops if elapsed time plus the proposed
  delay reaches or exceeds the budget. It never shortens the wait. The caller enforces the deadline
  when starting work.
- `while` stops on false and `until` stops on true. Both inspect the step context
  (`input`, `recurrences`, `elapsed`, `previousDelay`) before advancing the wrapped driver.
  The wrapped driver initializes on the first accepted input, so rejection draws no samples.
  Its elapsed time still starts at driver creation. A thrown predicate or delay transformation
  fails only that driver.
- `intersect(other)` stops if either schedule stops and otherwise emits the longer delay. Both observe
  the same instant. The other schedule is evaluated second, and it initializes only once the first
  permits a recurrence.
- `resetWhen(predicate)` and `resetAfter(threshold)` restart the wrapped schedule. See
  [Resetting](#resetting).

### Resetting

A reset replaces the state of the schedule it wraps, then evaluates the current input. This example
restarts its backoff after a success or a minute without an evaluation, yet never permits more than
100 recurrences in total.

```ts
import { exponential } from '@resilience/schedule'
import { Duration } from '@resilience/time'

const reconnect = exponential(Duration.milliseconds(100), { maximum: Duration.seconds(10) })
  .resetWhen<string>(({ input }) => input === 'success')
  .resetAfter(Duration.minutes(1))
  .limit(100)
```

- The wrapped schedule starts over with no recurrences or previous delay, and measures elapsed time
  from the reset. Combinators written after the reset keep their state.
- The random source keeps its position, so a reset never replays samples.
- `resetWhen` inspects the same step context as `while`. If its predicate throws, the driver fails
  without evaluating the wrapped schedule.
- `resetAfter` compares the monotonic gap between consecutive evaluations and resets when it equals
  or exceeds the threshold. The gap includes the wait itself, so choose a threshold longer than the
  longest delay plus the expected work. The first evaluation has no gap.
- Stop remains terminal. If the wrapped schedule stops, a later match cannot revive the driver.

### Backoff

```ts
import { exponential, fibonacci, linear } from '@resilience/schedule'
import { Duration } from '@resilience/time'

const initial = Duration.milliseconds(100)
const maximum = Duration.seconds(30)

linear({ initial, increment: Duration.milliseconds(100) }) // 100, 200, 300, 400, 500 ms
exponential(initial) // 100, 200, 400, 800, 1600 ms
exponential(initial, { factor: 1.5, maximum }) // 100, 150, 225, 337.5, 506.25 ms, up to 30 s
fibonacci(initial, { maximum }) // 100, 100, 200, 300, 500 ms, up to 30 s
```

The initial delay and linear increment must be positive. An exponential `factor` must be finite and
greater than one, and defaults to 2. It is read by its shortest decimal representation, so `1.1` is
exactly eleven tenths. Each exact term is rounded up to a whole nanosecond independently. A 1 ns
start with a factor of 1.5 produces 1, 2, 3, 4 and 6 ns.

Every strategy accepts a `maximum` of at least the initial delay. Growth stops there and later
recurrences repeat it. Without one, delays grow indefinitely. These schedules never stop on their own.

### Jitter

Jitter spreads recurrences that would otherwise coincide. `jittered` returns a new schedule and leaves
the original unchanged.

```ts
import {
  equalJitter,
  exponential,
  fullJitter,
  jittered,
  proportionalJitter,
} from '@resilience/schedule'
import { Duration } from '@resilience/time'

const backoff = exponential(Duration.milliseconds(100)) // 100, 200, 400 ms

jittered(backoff, fullJitter()) // 0–100, 0–200, 0–400 ms
jittered(backoff, equalJitter()) // 50–100, 100–200, 200–400 ms
jittered(backoff, proportionalJitter(0.2)) // 80–120, 160–240, 320–480 ms
```

For a delay `d`, a sample `u` in `[0, 1)` and a proportion `p` from zero to one inclusive:

| Jitter                  | Varied delay        |
| ----------------------- | ------------------- |
| `fullJitter()`          | `u × d`             |
| `equalJitter()`         | `(1 + u) × d / 2`   |
| `proportionalJitter(p)` | `d × (1 − p + 2pu)` |

The result is computed exactly, reading `u` and `p` by their shortest decimal representation, then
floored to a whole nanosecond. It never falls below the lower bound, so equal jitter on 3 ns emits at
least 2 ns.

Each permitted recurrence draws one sample from the driver's random source, even if its delay is zero.
Stop draws nothing. A sample outside `[0, 1)` throws a `RangeError` and fails the driver.

### Decorrelated jitter

`decorrelated(base, { maximum })` is a standalone backoff. To keep another schedule's stop decisions
and replace its delays, use `jittered(schedule, decorrelatedJitter(base, { maximum }))`. Both require
a positive base and a maximum at least as long as the base.

Each driver starts with `previous = base`. It samples `base + u × (3 × previous − base)`, floors to
whole nanoseconds, then caps at the maximum. The emitted delay becomes the next `previous`, so even
after reaching the cap the delay can decrease. With a 100 ms base, a 400 ms maximum and repeated
samples of 0.5, both forms emit 200, 350, 400 and 400 ms.

### Custom schedules

`initialize` creates each traversal's state from its `{ time, random }`. `step` receives that state
with the input, the number of recurrences already permitted, the time elapsed since `driver()` and
the previous delay.

```ts
import { createSchedule } from '@resilience/schedule'
import { Duration } from '@resilience/time'

const threeSpreadRecurrences = createSchedule(
  ({ random }) => random,
  (random, { recurrences }) =>
    recurrences < 3
      ? { type: 'continue', delay: Duration.milliseconds(Math.floor(random.next() * 1000)) }
      : { type: 'stop' },
)
```

Stop is terminal, and later calls evaluate nothing. If a step throws, the original error propagates
and that driver throws on every later call. Other drivers are unaffected.

To wrap another schedule, pass the whole `{ time, random }` value to its driver in `initialize`, then
advance that driver in `step`. This `time` holds one reading per evaluation, so nested drivers all observe the
same instant.

## Random sources

A `RandomSource` is any object whose `next()` returns a uniform sample in `[0, 1)`.

```ts
import { systemRandom, type RandomSource } from '@resilience/schedule'
import { createScriptedRandom, createSeededRandom } from '@resilience/schedule/testing'

const production: RandomSource = systemRandom
const replayed: RandomSource = createSeededRandom(1234567)
const boundaries: RandomSource = createScriptedRandom([0, 0.5, 1 - 2 ** -53])
```

- `systemRandom` draws from `Math.random()`. Do not use it for security-sensitive values.
- `createSeededRandom(seed)` replays a SplitMix64 sequence.
- `createScriptedRandom(samples)` returns the given samples in order and throws when a draw
  exceeds the script. Pass `{ onExhausted: 'repeat' }` to restart the script instead.

Each created source holds its own state, so concurrent sources never advance each other. The
testing sources never draw host randomness.

## Seeds and samples

A seed is the initial unsigned 64-bit SplitMix64 state, an integer from `0` through `2^64 - 1`.
A number must be a safe integer and names the same seed as the equal bigint. Any other number
or bigint throws a `RangeError`. Seeds are never wrapped, rounded or hashed.

Each draw adds `0x9e3779b97f4a7c15` to the state modulo 2^64, then mixes the new state into a
64-bit output `z`:

```text
z = state
z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9 mod 2^64
z = (z ^ (z >> 27)) * 0x94d049bb133111eb mod 2^64
z = z ^ (z >> 31)
```

The sample is the 53 most significant bits of `z` as a fraction, `(z >> 11) × 2^-53`. Every
sample is exactly representable as a number, and the largest is `1 - 2^-53`.

## Reference sequences

These are the first five outputs and samples for each seed. They were generated with a separate
C implementation of the algorithm above, and the portable tests verify the samples on every supported
host. Changing the sequence for an existing seed is a breaking change.

| Seed                   | Output `z`           | Sample                 |
| ---------------------- | -------------------- | ---------------------- |
| `0`                    | `0xe220a8397b1dcdaf` | `0.8833108082136426`   |
| `0`                    | `0x6e789e6aa1b965f4` | `0.43152799704850997`  |
| `0`                    | `0x06c45d188009454f` | `0.026433771592597743` |
| `0`                    | `0xf88bb8a8724c81ec` | `0.9708819781538285`   |
| `0`                    | `0x1b39896a51a8749b` | `0.10634669156721244`  |
| `1`                    | `0x910a2dec89025cc1` | `0.5665615751722809`   |
| `1`                    | `0xbeeb8da1658eec67` | `0.7457817572627011`   |
| `1`                    | `0xf893a2eefb32555e` | `0.9710027535867962`   |
| `1`                    | `0x71c18690ee42c90b` | `0.4443592170557721`   |
| `1`                    | `0x71bb54d8d101b5b9` | `0.44426470082635805`  |
| `1234567`              | `0x599ed017fb08fc85` | `0.3500795420214081`   |
| `1234567`              | `0x2c73f08458540fa5` | `0.17364409667091263`  |
| `1234567`              | `0x883ebce5a3f27c77` | `0.5322073040624192`   |
| `1234567`              | `0x3fbef740e9177b3f` | `0.24900765738229136`  |
| `1234567`              | `0xe3b8346708cb5ecd` | `0.889529490618583`    |
| `18446744073709551615` | `0xe4d971771b652c20` | `0.8939429202831845`   |
| `18446744073709551615` | `0xe99ff867dbf682c9` | `0.9125972035944532`   |
| `18446744073709551615` | `0x382ff84cb27281e9` | `0.21948196289526756`  |
| `18446744073709551615` | `0x6d1db36ccba982d2` | `0.4262344494451664`   |
| `18446744073709551615` | `0xb4a0472e578069ae` | `0.7055706489695709`   |
