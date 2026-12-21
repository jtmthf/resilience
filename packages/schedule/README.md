# @resilience/schedule

Synchronous random sources for scheduling. The package has no runtime dependencies, and both
entry points type-check with ECMAScript declarations alone.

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
C implementation of the algorithm above, and the packed-consumer checks verify the samples on every supported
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
