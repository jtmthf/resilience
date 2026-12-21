import { assert, bigInt, constant, double, integer, oneof, property } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  equalJitter,
  fixed,
  fullJitter,
  jittered,
  proportionalJitter,
  type Jitter,
  type RandomSource,
} from '../src/index.js'
import { createScriptedRandom, createSeededRandom } from '../src/testing.js'

function delays({
  jitter,
  delay,
  random,
  count,
}: {
  jitter: Jitter
  delay: bigint
  random: RandomSource
  count: number
}): bigint[] {
  const driver = jittered(fixed(Duration.nanoseconds(delay)), jitter).driver({
    time: createVirtualClock(),
    random,
  })
  return Array.from({ length: count }, () => {
    const decision = driver.next('input')
    if (decision.type === 'stop') throw new Error('A fixed delay must permit every recurrence')
    return decision.delay.nanoseconds
  })
}

const anyDelay = oneof(bigInt({ min: 0n, max: 20n }), bigInt({ min: 0n, max: 10n ** 30n }))
const anySample = oneof(
  constant(0),
  constant(1 - 2 ** -53),
  double({ min: 0, max: 1 - 2 ** -53, noNaN: true }),
)
/** Each jitter with its bounds as thousandths of the delay, so that tests can check them exactly. */
const anyJitter = oneof(
  constant({ jitter: fullJitter(), least: 0n, most: 1000n }),
  constant({ jitter: equalJitter(), least: 500n, most: 1000n }),
  integer({ min: 0, max: 1000 }).map((thousandths) => ({
    jitter: proportionalJitter(thousandths / 1000),
    least: 1000n - BigInt(thousandths),
    most: 1000n + BigInt(thousandths),
  })),
)

describe('Jitter properties', () => {
  it('never leaves its exact bounds, and starts from the least whole nanosecond in them', async () => {
    await assert(
      // oxlint-disable-next-line max-params -- fast-check passes one argument per generator.
      property(anyJitter, anyDelay, anySample, ({ jitter, least, most }, delay, sample) => {
        const [lowest = -1n, value = -1n] = delays({
          jitter,
          delay,
          random: createScriptedRandom([0, sample]),
          count: 2,
        })
        expect(lowest * 1000n >= delay * least && (lowest - 1n) * 1000n < delay * least).toBe(true)
        expect(value >= lowest && value * 1000n <= delay * most).toBe(true)
      }),
    )
  })

  it('never shortens a delay when the sample grows', async () => {
    await assert(
      // oxlint-disable-next-line max-params -- fast-check passes one argument per generator.
      property(anyJitter, anyDelay, anySample, anySample, ({ jitter }, delay, left, right) => {
        const samples = [Math.min(left, right), Math.max(left, right)]
        const [shorter = -1n, longer = -1n] = delays({
          jitter,
          delay,
          random: createScriptedRandom(samples),
          count: 2,
        })
        expect(shorter <= longer).toBe(true)
      }),
    )
  })

  it('replays a seed', async () => {
    await assert(
      property(
        anyJitter,
        anyDelay,
        bigInt({ min: 0n, max: 2n ** 64n - 1n }),
        // oxlint-disable-next-line max-params -- fast-check passes one argument per generator.
        ({ jitter }, delay, seed) => {
          const values = delays({ jitter, delay, random: createSeededRandom(seed), count: 10 })
          expect(delays({ jitter, delay, random: createSeededRandom(seed), count: 10 })).toEqual(
            values,
          )
        },
      ),
    )
  })

  it('spreads seeded delays evenly between the bounds', () => {
    // Quarters of the interval hold 1000 of 4000 uniform draws each, with a standard deviation of 27.
    for (const [jitter, least, width] of [
      [fullJitter(), 0n, 1_000_000n],
      [equalJitter(), 500_000n, 500_000n],
      [proportionalJitter(0.2), 800_000n, 400_000n],
    ] as const) {
      const quarters = [0, 0, 0, 0]
      for (const value of delays({
        jitter,
        delay: 1_000_000n,
        random: createSeededRandom(1),
        count: 4000,
      })) {
        const quarter = Number(((value - least) * 4n) / width)
        quarters[quarter] = (quarters[quarter] ?? 0) + 1
      }
      expect(quarters).toHaveLength(4)
      for (const count of quarters) expect(Math.abs(count - 1000)).toBeLessThan(140)
    }
  })
})
