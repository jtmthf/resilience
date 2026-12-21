import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  createSchedule,
  equalJitter,
  exponential,
  fixed,
  fullJitter,
  jittered,
  proportionalJitter,
  type Jitter,
  type RandomSource,
  type ScheduleContext,
  type ScheduleDriver,
} from '../src/index.js'
import { createScriptedRandom, createSeededRandom } from '../src/testing.js'

const LARGEST_SAMPLE = 1 - 2 ** -53

/** The next delay in nanoseconds, or stop. */
function outcome<Input>(driver: ScheduleDriver<Input>, input: Input): bigint | 'stop' {
  const decision = driver.next(input)
  return decision.type === 'stop' ? 'stop' : decision.delay.nanoseconds
}

/** The delays in nanoseconds that a jittered fixed delay emits, one for each sample. */
function sampled(jitter: Jitter, delay: bigint, samples: number[]) {
  const driver = jittered(fixed(Duration.nanoseconds(delay)), jitter).driver({
    time: createVirtualClock(),
    random: createScriptedRandom(samples),
  })
  return samples.map(() => outcome(driver, 'input'))
}

describe('full jitter', () => {
  it('scales the delay by the sample and floors the result', () => {
    expect(sampled(fullJitter(), 10n, [0, 0.25, 0.5, 0.99, LARGEST_SAMPLE])).toEqual([
      0n,
      2n,
      5n,
      9n,
      9n,
    ])
  })
})

describe('equal jitter', () => {
  it('retains half of the delay and randomizes the other half', () => {
    expect(sampled(equalJitter(), 100n, [0, 0.5, LARGEST_SAMPLE])).toEqual([50n, 75n, 99n])
  })

  it('rounds an odd half up so that it never emits less than half', () => {
    expect(sampled(equalJitter(), 3n, [0, 0.3, 0.4, LARGEST_SAMPLE])).toEqual([2n, 2n, 2n, 2n])
    expect(sampled(equalJitter(), 1n, [0, LARGEST_SAMPLE])).toEqual([1n, 1n])
  })
})

describe('proportional jitter', () => {
  it('varies the delay symmetrically by the proportion', () => {
    const samples = [0, 0.25, 0.5, 0.75, LARGEST_SAMPLE]
    expect(sampled(proportionalJitter(0.2), 1000n, samples)).toEqual([
      800n,
      900n,
      1000n,
      1100n,
      1199n,
    ])
  })

  it('accepts the bounds, from no variation to anything below twice the delay', () => {
    const samples = [0, 0.5, LARGEST_SAMPLE]
    expect(sampled(proportionalJitter(0), 7n, samples)).toEqual([7n, 7n, 7n])
    expect(sampled(proportionalJitter(1), 7n, samples)).toEqual([0n, 7n, 13n])
  })

  it('rounds a fractional lower bound up', () => {
    // The interval for 5 ns is [4.5, 5.5), so 5 ns is its only whole nanosecond.
    expect(sampled(proportionalJitter(0.1), 5n, [0, 0.4, LARGEST_SAMPLE])).toEqual([5n, 5n, 5n])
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

describe('every jitter', () => {
  const jitters = [fullJitter(), equalJitter(), proportionalJitter(0.5)]

  it('keeps a zero delay at zero and still draws one sample for it', () => {
    for (const jitter of jitters) {
      const random = createScriptedRandom([0.9, 0.25])
      const driver = jittered(fixed(Duration.zero), jitter).driver({
        time: createVirtualClock(),
        random,
      })
      expect(outcome(driver, 'input')).toBe(0n)
      expect(random.next()).toBe(0.25)
    }
  })

  it('stays exact for delays beyond floating-point precision', () => {
    const delay = 10n ** 30n + 6n
    expect(sampled(fullJitter(), delay, [0.5])).toEqual([5n * 10n ** 29n + 3n])
    expect(sampled(equalJitter(), delay, [0])).toEqual([5n * 10n ** 29n + 3n])
    expect(sampled(proportionalJitter(0.5), delay, [0, 0.5])).toEqual([5n * 10n ** 29n + 3n, delay])
  })

  it('reads samples and proportions by their shortest decimal representation', () => {
    // The binary value of 0.7 is slightly smaller, which would floor to 6 ns.
    expect(sampled(fullJitter(), 10n, [0.7, 1e-7])).toEqual([7n, 0n])
    expect(sampled(proportionalJitter(0.3), 10n, [0])).toEqual([7n])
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
    expect([outcome(driver, 80), outcome(driver, 0), outcome(driver, 80)]).toEqual([
      40n,
      'stop',
      'stop',
    ])
    expect(random.next()).toBe(0.25)
  })

  it('replays a seed whatever other traversals of the definition draw', () => {
    const time = createVirtualClock()
    const schedule = jittered(exponential(Duration.nanoseconds(1000)), fullJitter())
    const begin = (seed: number) => schedule.driver({ time, random: createSeededRandom(seed) })
    const left = begin(0)
    const right = begin(1234567)
    // The published samples start 0.8833, 0.43153, 0.026434 for 0 and 0.35008, 0.17364 for 1234567.
    expect([outcome(left, 0), outcome(right, 0), outcome(left, 0)]).toEqual([883n, 350n, 863n])
    expect([outcome(right, 0), outcome(left, 0)]).toEqual([347n, 105n])
    const replay = begin(0)
    expect([outcome(replay, 0), outcome(replay, 0), outcome(replay, 0)]).toEqual([883n, 863n, 105n])
  })

  it('leaves the original schedule unvaried', () => {
    const time = createVirtualClock()
    const backoff = exponential(Duration.nanoseconds(1000))
    const varied = jittered(backoff, fullJitter())
    outcome(varied.driver({ time, random: createScriptedRandom([0.5]) }), 'input')
    // Any draw would exhaust the empty script and throw.
    const plain = backoff.driver({ time, random: createScriptedRandom([]) })
    expect([outcome(plain, 'input'), outcome(plain, 'input')]).toEqual([1000n, 2000n])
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
    expect(outcome(driver, 'input')).toBe(15n)
  })
})
