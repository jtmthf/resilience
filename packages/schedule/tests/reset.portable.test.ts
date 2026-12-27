import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  createSchedule,
  decorrelated,
  exponential,
  fixed,
  type ScheduleContext,
} from '../src/index.js'
import { createScriptedRandom } from '../src/testing.js'
import { formatDecision, ms } from './helpers.js'

const describeContext = ({ input, recurrences, elapsed, previousDelay }: ScheduleContext<string>) =>
  `${input} #${recurrences} at ${elapsed.toString()} after ${previousDelay?.toString()}`

/** Waits 1 ms, recording the sample drawn on initialization and the context of each step. */
function recording(log: string[]) {
  return createSchedule(
    ({ random }) => {
      log.push(`start ${random.next()}`)
    },
    (_state, context: ScheduleContext<string>) => {
      log.push(describeContext(context))
      return { type: 'continue', delay: ms(1) }
    },
  )
}

describe('resetWhen', () => {
  it('resets the time origin without initializing a skipped intersection branch', () => {
    const time = createVirtualClock()
    const log: string[] = []
    const driver = fixed(ms(1))
      .while<string>((context) => {
        log.push(describeContext(context))
        return context.input !== 'reset'
      })
      .intersect(recording(log))
      .resetWhen(({ input }) => input === 'reset')
      .driver({ time, random: createScriptedRandom([0.25]) })

    time.advanceBy(ms(5))
    expect(formatDecision(driver.next('first'))).toBe('PT0.001S')
    time.advanceBy(ms(7))
    expect(formatDecision(driver.next('reset'))).toBe('stop')
    expect(log).toEqual([
      'first #0 at PT0.005S after undefined',
      'start 0.25',
      'first #0 at PT0.005S after undefined',
      'reset #0 at PT0S after undefined',
    ])
  })

  it('restarts the wrapped schedule before evaluating a matching input', () => {
    const driver = exponential(ms(100))
      .limit(2)
      .resetWhen<string>(({ input }) => input === 'success')
      .driver({ time: createVirtualClock() })
    expect(formatDecision(driver.next('failure'))).toBe('PT0.1S')
    expect(formatDecision(driver.next('failure'))).toBe('PT0.2S')
    expect(formatDecision(driver.next('success'))).toBe('PT0.1S')
    expect(formatDecision(driver.next('failure'))).toBe('PT0.2S')
    expect(formatDecision(driver.next('failure'))).toBe('stop')
  })

  it('gives the wrapped schedule fresh history while the enclosing history continues', () => {
    const time = createVirtualClock()
    const inner: string[] = []
    const outer: string[] = []
    const driver = recording(inner)
      .resetWhen(({ input }) => input === 'reset')
      .while((context) => {
        outer.push(describeContext(context))
        return true
      })
      .driver({ time, random: createScriptedRandom([0.25, 0.5]) })
    for (const input of ['a', 'reset', 'b']) {
      time.advanceBy(ms(5))
      driver.next(input)
    }
    expect(inner).toEqual([
      'start 0.25',
      'a #0 at PT0.005S after undefined',
      'start 0.5',
      'reset #0 at PT0S after undefined',
      'b #1 at PT0.005S after PT0.001S',
    ])
    expect(outer).toEqual([
      'a #0 at PT0.005S after undefined',
      'reset #1 at PT0.01S after PT0.001S',
      'b #2 at PT0.015S after PT0.001S',
    ])
  })

  it('initializes once when the first input matches, measuring elapsed time from it', () => {
    const time = createVirtualClock()
    const log: string[] = []
    const driver = recording(log)
      .resetWhen(() => true)
      .driver({ time, random: createScriptedRandom([0.5]) })
    time.advanceBy(ms(5))
    driver.next('reset')
    expect(log).toEqual(['start 0.5', 'reset #0 at PT0S after undefined'])
  })

  it('continues the random stream and forgets the previous decorrelated delay', () => {
    const driver = decorrelated(ms(100), { maximum: ms(400) })
      .resetWhen<string>(({ input }) => input === 'reset')
      .driver({ time: createVirtualClock(), random: createScriptedRandom([0.5, 0.5, 0.25]) })
    expect(formatDecision(driver.next('a'))).toBe('PT0.2S')
    expect(formatDecision(driver.next('b'))).toBe('PT0.35S')
    expect(formatDecision(driver.next('reset'))).toBe('PT0.15S')
  })

  it('never revives a stopped driver, nor checks its input', () => {
    const checked: string[] = []
    const driver = fixed(ms(1))
      .limit(1)
      .resetWhen<string>(({ input }) => {
        checked.push(input)
        return input === 'reset'
      })
      .driver({ time: createVirtualClock() })
    expect(formatDecision(driver.next('a'))).toBe('PT0.001S')
    expect(formatDecision(driver.next('b'))).toBe('stop')
    expect(formatDecision(driver.next('reset'))).toBe('stop')
    expect(checked).toEqual(['a', 'b'])
  })

  it('does not replenish an enclosing limit', () => {
    const driver = fixed(ms(1))
      .limit(1)
      .resetWhen(() => true)
      .limit(2)
      .driver({ time: createVirtualClock() })
    expect(formatDecision(driver.next(0))).toBe('PT0.001S')
    expect(formatDecision(driver.next(0))).toBe('PT0.001S')
    expect(formatDecision(driver.next(0))).toBe('stop')
  })

  it('propagates a predicate failure without evaluating the wrapped schedule', () => {
    const error = new Error('predicate failed')
    const log: string[] = []
    const schedule = recording(log).resetWhen(({ input }) => {
      if (input === 'bad') throw error
      return false
    })
    const options = { time: createVirtualClock(), random: createScriptedRandom([0.5]) }
    const driver = schedule.driver(options)
    let caught: unknown
    try {
      driver.next('bad')
    } catch (cause) {
      caught = cause
    }
    expect(caught).toBe(error)
    expect(() => driver.next('good')).toThrow('This schedule driver has failed')
    expect(log).toEqual([])
    expect(formatDecision(schedule.driver(options).next('good'))).toBe('PT0.001S')
  })

  it('resets one side of an intersection without disturbing the other', () => {
    const driver = exponential(ms(100))
      .resetWhen<string>(({ input }) => input === 'reset')
      .intersect(exponential(ms(50)).limit(4))
      .driver({ time: createVirtualClock() })
    expect(formatDecision(driver.next('a'))).toBe('PT0.1S')
    expect(formatDecision(driver.next('a'))).toBe('PT0.2S')
    expect(formatDecision(driver.next('reset'))).toBe('PT0.2S')
    expect(formatDecision(driver.next('a'))).toBe('PT0.4S')
    expect(formatDecision(driver.next('reset'))).toBe('stop')
  })
})

describe('resetAfter', () => {
  it('restarts when the gap between evaluations meets or exceeds the threshold', () => {
    const time = createVirtualClock()
    const driver = exponential(ms(1)).resetAfter(ms(10)).driver({ time })
    const nanosecond = Duration.nanoseconds(1)
    expect(formatDecision(driver.next(0))).toBe('PT0.001S')
    time.advanceBy(ms(10).subtract(nanosecond))
    expect(formatDecision(driver.next(0))).toBe('PT0.002S')
    time.advanceBy(ms(10))
    expect(formatDecision(driver.next(0))).toBe('PT0.001S')
    time.advanceBy(ms(9))
    expect(formatDecision(driver.next(0))).toBe('PT0.002S')
    time.advanceBy(ms(9))
    expect(formatDecision(driver.next(0))).toBe('PT0.004S')
    time.advanceBy(ms(10).add(nanosecond))
    expect(formatDecision(driver.next(0))).toBe('PT0.001S')
  })

  it('has no gap to measure before the first evaluation', () => {
    const time = createVirtualClock()
    const driver = fixed(ms(1)).limitElapsed(ms(10)).resetAfter(ms(5)).driver({ time })
    time.advanceBy(ms(9))
    expect(formatDecision(driver.next(0))).toBe('stop')
  })

  it('ignores wall-clock corrections', () => {
    const time = createVirtualClock()
    const driver = exponential(ms(1)).resetAfter(ms(10)).driver({ time })
    expect(formatDecision(driver.next(0))).toBe('PT0.001S')
    time.setWallClock(time.wallNow().add(Duration.hours(1)))
    expect(formatDecision(driver.next(0))).toBe('PT0.002S')
  })

  it('tracks inactivity separately in each driver and continues its random stream', () => {
    const time = createVirtualClock()
    const log: string[] = []
    const schedule = recording(log).resetAfter(ms(10))
    const first = schedule.driver({ time, random: createScriptedRandom([0.1, 0.2]) })
    const second = schedule.driver({ time, random: createScriptedRandom([0.3]) })
    first.next('first')
    time.advanceBy(ms(6))
    second.next('second')
    time.advanceBy(ms(4))
    first.next('first')
    second.next('second')
    expect(log).toEqual([
      'start 0.1',
      'first #0 at PT0S after undefined',
      'start 0.3',
      'second #0 at PT0.006S after undefined',
      'start 0.2',
      'first #0 at PT0S after undefined',
      'second #1 at PT0.01S after PT0.001S',
    ])
  })

  it('never revives a stopped driver', () => {
    const time = createVirtualClock()
    const driver = fixed(ms(1)).limit(0).resetAfter(ms(10)).driver({ time })
    expect(formatDecision(driver.next(0))).toBe('stop')
    time.advanceBy(ms(10))
    expect(formatDecision(driver.next(0))).toBe('stop')
  })

  it('rejects a threshold that is not a duration input before any traversal', () => {
    // @ts-expect-error thresholds are Durations or duration strings
    expect(() => fixed(ms(1)).resetAfter(10)).toThrow(
      'Expected a Duration or string, received number',
    )
  })
})

describe('nested resets', () => {
  it('checks the outer reset first and refreshes only the state each one wraps', () => {
    const time = createVirtualClock()
    const log: string[] = []
    const driver = recording(log)
      .resetWhen((context) => {
        log.push(`inner check ${describeContext(context)}`)
        return context.input === 'inner'
      })
      .resetWhen((context) => {
        log.push(`outer check ${describeContext(context)}`)
        return context.input === 'outer'
      })
      .driver({ time, random: createScriptedRandom([0.1, 0.2, 0.3]) })
    for (const input of ['a', 'inner', 'outer']) {
      driver.next(input)
      time.advanceBy(ms(1))
    }
    expect(log).toEqual([
      'outer check a #0 at PT0S after undefined',
      'inner check a #0 at PT0S after undefined',
      'start 0.1',
      'a #0 at PT0S after undefined',
      'outer check inner #1 at PT0.001S after PT0.001S',
      'inner check inner #1 at PT0.001S after PT0.001S',
      'start 0.2',
      'inner #0 at PT0S after undefined',
      'outer check outer #2 at PT0.002S after PT0.001S',
      'inner check outer #0 at PT0S after undefined',
      'start 0.3',
      'outer #0 at PT0S after undefined',
    ])
  })

  it('keeps a limit between the resets until the outer one matches', () => {
    const time = createVirtualClock()
    const schedule = exponential(ms(1))
      .resetAfter(ms(10))
      .limit(2)
      .resetWhen<string>(({ input }) => input === 'reset')
    const idle = schedule.driver({ time })
    const matched = schedule.driver({ time })
    for (const driver of [idle, matched]) expect(formatDecision(driver.next('a'))).toBe('PT0.001S')
    time.advanceBy(ms(10))
    for (const driver of [idle, matched]) expect(formatDecision(driver.next('a'))).toBe('PT0.001S')
    expect(formatDecision(idle.next('a'))).toBe('stop')
    expect(formatDecision(matched.next('reset'))).toBe('PT0.001S')
    expect(formatDecision(matched.next('a'))).toBe('PT0.002S')
    expect(formatDecision(matched.next('a'))).toBe('stop')
  })
})
