import { describe, expect, it } from '@fixture/test-runner'
import { Duration, WallClockInstant } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  createSchedule,
  fixed,
  immediate,
  type ScheduleContext,
  type ScheduleDecision,
  type ScheduleDriver,
} from '../src/index.js'
import { createScriptedRandom, createSeededRandom } from '../src/testing.js'

const ms = (quantity: number) => Duration.milliseconds(quantity)

/** Durations hide their value from structural equality, so compare their serialized form. */
const outcome = (decision: ScheduleDecision) =>
  decision.type === 'stop' ? 'stop' : decision.delay.toString()

/** Returns what the action threw, wrapped so that a thrown undefined is distinguishable. */
function thrownBy(action: () => unknown): { readonly error: unknown } | undefined {
  try {
    action()
    return undefined
  } catch (error) {
    return { error }
  }
}

/** Counts readings of a clock that moves 1 ms before each, so extra readings show. */
function countingTime() {
  const clock = createVirtualClock()
  let readings = 0
  const time = {
    monotonicNow() {
      readings += 1
      clock.advanceBy(ms(1))
      return clock.monotonicNow()
    },
  }
  return { time, readings: () => readings }
}

describe('fixed and immediate schedules', () => {
  it('permits every recurrence after the same delay, whatever the input', () => {
    const driver = fixed(ms(100)).driver({ time: createVirtualClock() })
    for (const input of ['failure', 503, undefined]) {
      expect(outcome(driver.next(input))).toBe('PT0.1S')
    }
  })

  it('permits zero delay, which immediate() names', () => {
    const time = createVirtualClock()
    for (const schedule of [fixed(Duration.zero), immediate()]) {
      expect(outcome(schedule.driver({ time }).next('input'))).toBe('PT0S')
    }
  })

  it('rejects a delay that is not a Duration before any traversal', () => {
    // @ts-expect-error delays are explicit Durations
    expect(() => fixed(100)).toThrow('Expected a Duration, received number')
  })
})

describe('createSchedule', () => {
  it('supplies input, prior recurrences, elapsed time and the previous delay to each step', () => {
    const time = createVirtualClock({ monotonic: Duration.seconds(5) })
    const seen: unknown[] = []
    const schedule = createSchedule(
      () => ({ delay: 10 }),
      (state, { input, recurrences, elapsed, previousDelay }: ScheduleContext<string>) => {
        seen.push([input, recurrences, elapsed.toString(), previousDelay?.toString()])
        state.delay *= 2
        return { type: 'continue', delay: ms(state.delay) }
      },
    )
    const driver = schedule.driver({ time })
    time.advanceBy(ms(7))
    expect(outcome(driver.next('first'))).toBe('PT0.02S')
    time.advanceBy(ms(20))
    expect(outcome(driver.next('second'))).toBe('PT0.04S')
    driver.next('third')
    expect(seen).toEqual([
      ['first', 0, 'PT0.007S', undefined],
      ['second', 1, 'PT0.027S', 'PT0.02S'],
      ['third', 2, 'PT0.027S', 'PT0.04S'],
    ])
  })

  it('stays stopped without reading time, drawing randomness or running user code', () => {
    const { time, readings } = countingTime()
    let steps = 0
    // A second draw would exhaust the script and throw.
    const random = createScriptedRandom([0.5])
    const schedule = createSchedule(
      (environment) => environment.random,
      (source) => {
        steps += 1
        return source.next() < 1 ? { type: 'stop' } : { type: 'continue', delay: ms(1) }
      },
    )
    const driver = schedule.driver({ time, random })
    expect(outcome(driver.next(1))).toBe('stop')
    const before = readings()
    expect([outcome(driver.next(2)), outcome(driver.next(3))]).toEqual(['stop', 'stop'])
    expect([readings(), steps]).toEqual([before, 1])
  })

  it('propagates the original error from a step and fails every later use of that driver', () => {
    const { time, readings } = countingTime()
    for (const error of [new Error('broken step'), undefined]) {
      let steps = 0
      const schedule = createSchedule(
        () => undefined,
        (_, { input }: ScheduleContext<string>) => {
          steps += 1
          if (input === 'bad') throw error
          return { type: 'continue', delay: ms(1) }
        },
      )
      const driver = schedule.driver({ time })
      const sibling = schedule.driver({ time })
      driver.next('good')
      const thrown = thrownBy(() => driver.next('bad'))
      expect(thrown !== undefined && thrown.error === error).toBe(true)
      const before = readings()
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const failure = thrownBy(() => driver.next('good'))?.error
        expect(failure instanceof Error && failure.message).toBe(
          'This schedule driver has failed; create a new one',
        )
        expect(failure instanceof Error && failure.cause).toBe(error)
      }
      expect(readings()).toBe(before)
      expect(steps).toBe(2)
      expect(outcome(sibling.next('good'))).toBe('PT0.001S')
      expect(outcome(schedule.driver({ time }).next('good'))).toBe('PT0.001S')
    }
  })

  it('shares one reading per evaluation across nested schedules', () => {
    const { time, readings } = countingTime()
    const elapsedTimes: string[] = []
    const inner = createSchedule(
      () => undefined,
      (_, { elapsed }) => {
        elapsedTimes.push(`inner ${elapsed.toString()}`)
        return { type: 'continue', delay: ms(1) }
      },
    )
    const outer = createSchedule(
      (environment) => [inner.driver(environment), inner.driver(environment)] as const,
      ([left, right], { input, elapsed }) => {
        elapsedTimes.push(`outer ${elapsed.toString()}`)
        left.next(input)
        return right.next(input)
      },
    )
    const driver = outer.driver({ time })
    expect(readings()).toBe(1)
    driver.next('input')
    driver.next('input')
    expect(readings()).toBe(3)
    expect(elapsedTimes).toEqual([
      'outer PT0.001S',
      'inner PT0.001S',
      'inner PT0.001S',
      'outer PT0.002S',
      'inner PT0.002S',
      'inner PT0.002S',
    ])
  })

  it.each([
    ['nothing', undefined],
    ['an unknown type', { type: 'pause' }],
    ['a missing delay', { type: 'continue' }],
    ['a delay without a unit', { type: 'continue', delay: 100 }],
    ['a promise', Promise.resolve({ type: 'stop' })],
  ])('fails the driver when a step returns %s', (_, value) => {
    const step = () => value as ScheduleDecision
    const driver = createSchedule(() => undefined, step).driver({ time: createVirtualClock() })
    expect(() => driver.next('input')).toThrow(TypeError)
    expect(() => driver.next('input')).toThrow('This schedule driver has failed')
  })

  it('rejects a step that advances its own driver', () => {
    let steps = 0
    const driver: ScheduleDriver<unknown> = createSchedule(
      () => undefined,
      () => {
        steps += 1
        return driver.next('nested')
      },
    ).driver({ time: createVirtualClock() })
    expect(() => driver.next('input')).toThrow('A schedule step cannot advance its own driver')
    expect(steps).toBe(1)
  })

  it('initializes every traversal and propagates an initialization error', () => {
    const time = createVirtualClock()
    const error = new Error('broken initializer')
    let traversals = 0
    const schedule = createSchedule(
      () => {
        traversals += 1
        if (traversals === 2) throw error
      },
      () => ({ type: 'stop' }),
    )
    expect(traversals).toBe(0)
    schedule.driver({ time })
    expect(thrownBy(() => schedule.driver({ time }))?.error).toBe(error)
    schedule.driver({ time })
    expect(traversals).toBe(3)
  })
})

describe('concurrent traversals', () => {
  /** Waits a whole number of milliseconds drawn from the traversal's random source. */
  const sampled = createSchedule(
    ({ random }) => ({ random, total: 0 }),
    (state, { recurrences }) => {
      if (recurrences === 3) return { type: 'stop' }
      state.total += Math.floor(state.random.next() * 1000)
      return { type: 'continue', delay: ms(state.total) }
    },
  )

  it('keeps interleaved seeded streams, state and elapsed time independent', () => {
    // Milliseconds accumulate from the published samples for each seed:
    // 0 draws 0.883, 0.431, 0.026 and 1234567 draws 0.350, 0.173, 0.532.
    const time = createVirtualClock()
    const left = sampled.driver({ time, random: createSeededRandom(0) })
    const right = sampled.driver({ time, random: createSeededRandom(1234567) })
    const next = (driver: ScheduleDriver<unknown>) => outcome(driver.next(undefined))
    expect([next(left), next(left), next(right)]).toEqual(['PT0.883S', 'PT1.314S', 'PT0.35S'])
    expect([next(right), next(left), next(right)]).toEqual(['PT0.523S', 'PT1.34S', 'PT1.055S'])
    expect([next(left), next(right)]).toEqual(['stop', 'stop'])

    const replay = sampled.driver({ time, random: createSeededRandom(0) })
    expect([next(replay), next(replay), next(replay), next(replay)]).toEqual([
      'PT0.883S',
      'PT1.314S',
      'PT1.34S',
      'stop',
    ])
  })

  it('measures elapsed time from the creation of each driver', () => {
    const time = createVirtualClock()
    const echo = createSchedule(
      () => undefined,
      (_, { elapsed }) => ({ type: 'continue', delay: elapsed }),
    )
    const early = echo.driver({ time })
    time.advanceBy(ms(5))
    const late = echo.driver({ time })
    time.setWallClock(WallClockInstant.fromEpochNanoseconds(-1n))
    time.advanceBy(ms(2))
    expect([outcome(early.next(0)), outcome(late.next(0))]).toEqual(['PT0.007S', 'PT0.002S'])
  })

  it('uses the system clock and random source by default', () => {
    const decision = sampled.driver().next('input')
    expect(decision.type).toBe('continue')
  })
})
