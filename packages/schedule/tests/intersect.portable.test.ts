import { expect, it } from '@fixture/test-runner'
import { Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  createSchedule,
  fixed,
  fullJitter,
  type ScheduleContext,
  type ScheduleDriver,
} from '../src/index.js'
import { createScriptedRandom } from '../src/testing.js'

const ms = (quantity: number) => Duration.milliseconds(quantity)

function outcome<Input>(driver: ScheduleDriver<Input>, input: Input) {
  const decision = driver.next(input)
  return decision.type === 'stop' ? 'stop' : decision.delay.toString()
}

/** Emits scripted delays, then stops, recording each initialization and step. */
function scripted({
  name,
  delays,
  log,
}: {
  name: string
  delays: readonly number[]
  log: string[]
}) {
  return createSchedule(
    ({ random }) => {
      log.push(`${name} starts with ${random.next()}`)
    },
    (_state, { input, recurrences, elapsed }: ScheduleContext<string>) => {
      log.push(`${name} ${input} at ${elapsed.toString()}`)
      const delay = delays[recurrences]
      return delay === undefined ? { type: 'stop' } : { type: 'continue', delay: ms(delay) }
    },
  )
}

it('emits the longer delay, evaluating left to right at one observed instant', () => {
  const clock = createVirtualClock()
  // Every reading differs, so sides that read separately would report different elapsed times.
  const time = {
    monotonicNow() {
      clock.advanceBy(ms(1))
      return clock.monotonicNow()
    },
  }
  const log: string[] = []
  const driver = scripted({ name: 'left', delays: [10, 30, 20], log })
    .intersect(scripted({ name: 'right', delays: [20, 10, 20], log }))
    .driver({ time, random: createScriptedRandom([0.25, 0.5]) })
  expect(outcome(driver, 'a')).toBe('PT0.02S')
  expect(outcome(driver, 'b')).toBe('PT0.03S')
  expect(outcome(driver, 'c')).toBe('PT0.02S')
  expect(log).toEqual([
    'left starts with 0.25',
    'left a at PT0.001S',
    'right starts with 0.5',
    'right a at PT0.001S',
    'left b at PT0.002S',
    'right b at PT0.002S',
    'left c at PT0.003S',
    'right c at PT0.003S',
  ])
})

it('stops when either side stops, without evaluating the right after the left', () => {
  const log: string[] = []
  const random = createScriptedRandom([0, 0, 0])
  const options = { time: createVirtualClock(), random }
  const leftStops = scripted({ name: 'left', delays: [], log }).intersect(
    scripted({ name: 'right', delays: [10], log }),
  )
  const first = leftStops.driver(options)
  expect(outcome(first, 'a')).toBe('stop')
  expect(outcome(first, 'b')).toBe('stop')
  expect(log).toEqual(['left starts with 0', 'left a at PT0S'])

  log.length = 0
  const rightStops = scripted({ name: 'left', delays: [10], log }).intersect(
    scripted({ name: 'right', delays: [], log }),
  )
  const second = rightStops.driver(options)
  expect(outcome(second, 'a')).toBe('stop')
  expect(outcome(second, 'b')).toBe('stop')
  expect(log).toEqual([
    'left starts with 0',
    'left a at PT0S',
    'right starts with 0',
    'right a at PT0S',
  ])
})

it('draws samples from the left before the right', () => {
  const driver = fixed(ms(100))
    .jittered(fullJitter())
    .intersect(fixed(ms(1000)).jittered(fullJitter()))
    .driver({ time: createVirtualClock(), random: createScriptedRandom([0.9, 0.01, 0.1, 0.8]) })
  expect(outcome(driver, 0)).toBe('PT0.09S')
  expect(outcome(driver, 0)).toBe('PT0.8S')
})

it('measures the elapsed time of both sides from the creation of the driver', () => {
  const time = createVirtualClock()
  const driver = fixed(ms(1))
    .intersect(fixed(ms(1)).limitElapsed(ms(10)))
    .driver({ time })
  time.advanceBy(ms(9))
  expect(outcome(driver, 0)).toBe('stop')
})

it('fails the whole intersection with the original error from either side', () => {
  const error = new Error('step failed')
  const time = createVirtualClock()
  const failing = createSchedule(
    () => undefined,
    () => {
      throw error
    },
  )
  for (const schedule of [fixed(ms(1)).intersect(failing), failing.intersect(fixed(ms(1)))]) {
    const driver = schedule.driver({ time })
    let caught: unknown
    try {
      driver.next(0)
    } catch (cause) {
      caught = cause
    }
    expect(caught).toBe(error)
    expect(() => driver.next(0)).toThrow('This schedule driver has failed')
  }
})

it('rejects a value that is not a schedule before any traversal', () => {
  // @ts-expect-error a schedule is required
  expect(() => fixed(ms(1)).intersect(fixed)).toThrow('Expected a Schedule, received function')
})
