import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  createSchedule,
  decorrelated,
  decorrelatedJitter,
  equalJitter,
  exponential,
  fixed,
  fullJitter,
  jittered,
  proportionalJitter,
  type Jitter,
  type RandomSource,
  type ScheduleContext,
} from '../src/index.js'
import { createScriptedRandom, createSeededRandom } from '../src/testing.js'
import { ms, nextDelayInNanoseconds } from './helpers.js'

const LARGEST_SAMPLE = 1 - 2 ** -53

/** The delays in nanoseconds that a jittered fixed delay emits, one for each sample. */
function sampled({ jitter, delay, samples }: { jitter: Jitter; delay: bigint; samples: number[] }) {
  const driver = jittered(fixed(Duration.nanoseconds(delay)), jitter).driver({
    time: createVirtualClock(),
    random: createScriptedRandom(samples),
  })
  return samples.map(() => nextDelayInNanoseconds(driver, 'input'))
}

describe('decorrelated jitter and backoff', () => {
  function schedules(base: Duration, maximum: Duration) {
    return [
      jittered(fixed(Duration.zero), decorrelatedJitter(base, { maximum })),
      decorrelated(base, { maximum }),
    ]
  }

  it('samples from the base towards three times the previous emitted delay', () => {
    for (const schedule of schedules(ms(100), ms(400))) {
      const driver = schedule.driver({
        time: createVirtualClock(),
        random: createScriptedRandom([0.5, 0.5, 0.5, 0.5]),
      })
      expect(Array.from({ length: 4 }, () => nextDelayInNanoseconds(driver, 0))).toEqual([
        200_000_000n,
        350_000_000n,
        400_000_000n,
        400_000_000n,
      ])
    }
  })

  it('requires a positive base and an explicit maximum at least as long', () => {
    const base = Duration.nanoseconds(2)
    for (const define of [decorrelatedJitter, decorrelated]) {
      expect(() => define(Duration.zero, { maximum: base })).toThrow(RangeError)
      expect(() => define(base, { maximum: Duration.nanoseconds(1) })).toThrow(RangeError)
      // @ts-expect-error a maximum is required
      expect(() => define(base, {})).toThrow(TypeError)
      // @ts-expect-error the base must be a Duration or duration string
      expect(() => define(1, { maximum: base })).toThrow(TypeError)
    }
  })

  it('caps after sampling and remembers only the capped, floored nanoseconds', () => {
    for (const schedule of schedules(Duration.nanoseconds(3), Duration.nanoseconds(7))) {
      const samples = [LARGEST_SAMPLE, 0.2, 0.19, 0, 0.5]
      const driver = schedule.driver({
        time: createVirtualClock(),
        random: createScriptedRandom(samples),
      })
      // The first draw floors to 8 and caps at 7. The next floors 3 + 0.2 × 18 to 6.
      expect(samples.map(() => nextDelayInNanoseconds(driver, 0))).toEqual([7n, 6n, 5n, 3n, 6n])
    }
  })

  it('keeps interleaved histories independent and replays a seed from the base', () => {
    for (const schedule of schedules(Duration.nanoseconds(100), Duration.nanoseconds(500))) {
      const time = createVirtualClock()
      const begin = (seed: number) => schedule.driver({ time, random: createSeededRandom(seed) })
      const left = begin(0)
      const right = begin(1234567)
      expect([
        nextDelayInNanoseconds(left, 0),
        nextDelayInNanoseconds(right, 0),
        nextDelayInNanoseconds(left, 0),
      ]).toEqual([276n, 170n, 414n])
      expect(nextDelayInNanoseconds(right, 0)).toBe(171n)
      const replay = begin(0)
      expect([nextDelayInNanoseconds(replay, 0), nextDelayInNanoseconds(replay, 0)]).toEqual([
        276n,
        414n,
      ])
    }
  })

  it('rejects invalid explicit history before sampling', () => {
    const base = Duration.nanoseconds(3)
    const jitter = decorrelatedJitter(base, { maximum: Duration.nanoseconds(7) })
    const random = createScriptedRandom([0.5])
    // @ts-expect-error a plain object is not an emitted Duration
    expect(() => jitter.vary({ delay: base, random, previousDelay: { nanoseconds: 0n } })).toThrow(
      TypeError,
    )
    expect(() => jitter.vary({ delay: base, random, previousDelay: Duration.zero })).toThrow(
      RangeError,
    )
    expect(() =>
      jitter.vary({ delay: base, random, previousDelay: Duration.nanoseconds(8) }),
    ).toThrow(RangeError)
    // @ts-expect-error a string is not an emitted Duration
    expect(() => jitter.vary({ delay: base, random, previousDelay: '3ns' })).toThrow(TypeError)
    expect(random.next()).toBe(0.5)
  })
})

describe('full jitter', () => {
  it('scales the delay by the sample and floors the result', () => {
    expect(
      sampled({ jitter: fullJitter(), delay: 10n, samples: [0, 0.25, 0.5, 0.99, LARGEST_SAMPLE] }),
    ).toEqual([0n, 2n, 5n, 9n, 9n])
  })
})

describe('equal jitter', () => {
  it('retains half of the delay and randomizes the other half', () => {
    expect(
      sampled({ jitter: equalJitter(), delay: 100n, samples: [0, 0.5, LARGEST_SAMPLE] }),
    ).toEqual([50n, 75n, 99n])
  })

  it('rounds an odd half up so that it never emits less than half', () => {
    expect(
      sampled({ jitter: equalJitter(), delay: 3n, samples: [0, 0.3, 0.4, LARGEST_SAMPLE] }),
    ).toEqual([2n, 2n, 2n, 2n])
    expect(sampled({ jitter: equalJitter(), delay: 1n, samples: [0, LARGEST_SAMPLE] })).toEqual([
      1n,
      1n,
    ])
  })
})

describe('proportional jitter', () => {
  it('varies the delay symmetrically by the proportion', () => {
    const samples = [0, 0.25, 0.5, 0.75, LARGEST_SAMPLE]
    expect(sampled({ jitter: proportionalJitter(0.2), delay: 1000n, samples })).toEqual([
      800n,
      900n,
      1000n,
      1100n,
      1199n,
    ])
  })

  it('accepts the bounds, from no variation to anything below twice the delay', () => {
    const samples = [0, 0.5, LARGEST_SAMPLE]
    expect(sampled({ jitter: proportionalJitter(0), delay: 7n, samples })).toEqual([7n, 7n, 7n])
    expect(sampled({ jitter: proportionalJitter(1), delay: 7n, samples })).toEqual([0n, 7n, 13n])
  })

  it('rounds a fractional lower bound up', () => {
    // The interval for 5 ns is [4.5, 5.5), so 5 ns is its only whole nanosecond.
    expect(
      sampled({ jitter: proportionalJitter(0.1), delay: 5n, samples: [0, 0.4, LARGEST_SAMPLE] }),
    ).toEqual([5n, 5n, 5n])
  })

  it('rejects proportions outside zero to one before any traversal', () => {
    for (const proportion of [-0.1, 1 + Number.EPSILON, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => proportionalJitter(proportion)).toThrow(
        `Jitter proportion must be from 0 to 1, received ${proportion}`,
      )
    }
    // @ts-expect-error proportions are numbers
    expect(() => proportionalJitter('0.1')).toThrow(
      'Expected a jitter proportion as a number, received string',
    )
  })
})

describe('delay-scaling jitter', () => {
  const jitters = [fullJitter(), equalJitter(), proportionalJitter(0.5)]

  it('keeps a zero delay at zero and still draws one sample for it', () => {
    for (const jitter of jitters) {
      const random = createScriptedRandom([0.9, 0.25])
      const driver = jittered(fixed(Duration.zero), jitter).driver({
        time: createVirtualClock(),
        random,
      })
      expect(nextDelayInNanoseconds(driver, 'input')).toBe(0n)
      expect(random.next()).toBe(0.25)
    }
  })

  it('stays exact for delays beyond floating-point precision', () => {
    const delay = 10n ** 30n + 6n
    expect(sampled({ jitter: fullJitter(), delay, samples: [0.5] })).toEqual([5n * 10n ** 29n + 3n])
    expect(sampled({ jitter: equalJitter(), delay, samples: [0] })).toEqual([5n * 10n ** 29n + 3n])
    expect(sampled({ jitter: proportionalJitter(0.5), delay, samples: [0, 0.5] })).toEqual([
      5n * 10n ** 29n + 3n,
      delay,
    ])
  })

  it('reads samples and proportions by their shortest decimal representation', () => {
    // The binary value of 0.7 is slightly smaller, which would floor to 6 ns.
    expect(sampled({ jitter: fullJitter(), delay: 10n, samples: [0.7, 1e-7] })).toEqual([7n, 0n])
    expect(sampled({ jitter: proportionalJitter(0.3), delay: 10n, samples: [0] })).toEqual([7n])
  })

  it('fails the driver when a source leaves [0, 1)', () => {
    for (const jitter of jitters) {
      for (const sample of [-0.1, 1, Number.NaN]) {
        const random: RandomSource = { next: () => sample }
        const driver = jittered(fixed(Duration.seconds(1)), jitter).driver({
          time: createVirtualClock(),
          random,
        })
        expect(() => driver.next('input')).toThrow(
          `Expected random sample in [0, 1), received ${sample}`,
        )
        expect(() => driver.next('input')).toThrow('This schedule driver has failed')
      }
    }
  })
})

describe('jittered', () => {
  it('rejects a value that is not a jitter before any traversal', () => {
    // @ts-expect-error the factory must be called
    expect(() => jittered(fixed(Duration.zero), fullJitter)).toThrow(
      'Expected a Jitter, received function',
    )
  })

  it('fails the driver when a source draws something other than a number', () => {
    // @ts-expect-error samples are numbers
    const random: RandomSource = { next: () => '0.5' }
    const driver = jittered(fixed(Duration.seconds(1)), fullJitter()).driver({
      time: createVirtualClock(),
      random,
    })
    expect(() => driver.next('input')).toThrow(
      'Expected random sample as a number, received string',
    )
  })

  it('passes input through and preserves stop without drawing', () => {
    const schedule = createSchedule(
      () => undefined,
      (_, { input }: ScheduleContext<number>) =>
        input === 0 ? { type: 'stop' } : { type: 'continue', delay: Duration.nanoseconds(input) },
    )
    const random = createScriptedRandom([0.5, 0.25])
    const driver = jittered(schedule, fullJitter()).driver({ time: createVirtualClock(), random })
    expect([
      nextDelayInNanoseconds(driver, 80),
      nextDelayInNanoseconds(driver, 0),
      nextDelayInNanoseconds(driver, 80),
    ]).toEqual([40n, 'stop', 'stop'])
    expect(random.next()).toBe(0.25)
  })

  it('replays a seed whatever other traversals of the definition draw', () => {
    const time = createVirtualClock()
    const schedule = jittered(exponential(Duration.nanoseconds(1000)), fullJitter())
    const begin = (seed: number) => schedule.driver({ time, random: createSeededRandom(seed) })
    const left = begin(0)
    const right = begin(1234567)
    // The published samples start 0.8833, 0.43153, 0.026434 for 0 and 0.35008, 0.17364 for 1234567.
    expect([
      nextDelayInNanoseconds(left, 0),
      nextDelayInNanoseconds(right, 0),
      nextDelayInNanoseconds(left, 0),
    ]).toEqual([883n, 350n, 863n])
    expect([nextDelayInNanoseconds(right, 0), nextDelayInNanoseconds(left, 0)]).toEqual([
      347n,
      105n,
    ])
    const replay = begin(0)
    expect([
      nextDelayInNanoseconds(replay, 0),
      nextDelayInNanoseconds(replay, 0),
      nextDelayInNanoseconds(replay, 0),
    ]).toEqual([883n, 863n, 105n])
  })

  it('leaves the original schedule unvaried', () => {
    const time = createVirtualClock()
    const backoff = exponential(Duration.nanoseconds(1000))
    const varied = jittered(backoff, fullJitter())
    nextDelayInNanoseconds(varied.driver({ time, random: createScriptedRandom([0.5]) }), 'input')
    // Any draw would exhaust the empty script and throw.
    const plain = backoff.driver({ time, random: createScriptedRandom([]) })
    expect([
      nextDelayInNanoseconds(plain, 'input'),
      nextDelayInNanoseconds(plain, 'input'),
    ]).toEqual([1000n, 2000n])
  })

  it('applies transformations in the order they wrap the schedule', () => {
    const schedule = jittered(
      jittered(fixed(Duration.nanoseconds(100)), equalJitter()),
      fullJitter(),
    )
    const driver = schedule.driver({
      time: createVirtualClock(),
      random: createScriptedRandom([0.5, 0.2]),
    })
    // Equal jitter takes 0.5 and emits 75 ns, then full jitter takes 0.2.
    expect(nextDelayInNanoseconds(driver, 'input')).toBe(15n)
  })
})
