import { expect, it } from '@fixture/test-runner'
import { Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  createSchedule,
  fixed,
  fullJitter,
  jittered,
  proportionalJitter,
  type ScheduleDriver,
} from '../src/index.js'
import { createScriptedRandom } from '../src/testing.js'

const second = Duration.seconds(1)

function outcome<Input>(driver: ScheduleDriver<Input>, input: Input) {
  const decision = driver.next(input)
  return decision.type === 'stop' ? 'stop' : decision.delay.nanoseconds
}

it('limits recurrences per driver without drawing past the limit or changing the original', () => {
  const original = jittered(fixed(second), fullJitter())
  const limited = original.limit(1)
  const options = { time: createVirtualClock(), random: createScriptedRandom([0.5, 0.25, 0, 0]) }
  const first = limited.driver(options)
  const other = limited.driver(options)
  expect(outcome(original.limit(0).driver(options), 0)).toBe('stop')
  expect(outcome(first, 0)).toBe(500_000_000n)
  expect(outcome(first, 0)).toBe('stop')
  expect(outcome(other, 0)).toBe(250_000_000n)
  const unlimited = original.driver(options)
  expect(outcome(unlimited, 0)).toBe(0n)
  expect(outcome(unlimited, 0)).toBe(0n)
  for (const count of [-1, 0.5, Infinity, 2 ** 53]) {
    expect(() => original.limit(count)).toThrow(RangeError)
  }
})

it('permits only delays ending strictly before the elapsed budget', () => {
  for (const delay of [3, 4, 5]) {
    const time = createVirtualClock()
    const driver = fixed(Duration.seconds(delay))
      .limitElapsed(Duration.seconds(10))
      .driver({ time })
    time.advanceBy(Duration.seconds(6))
    expect(outcome(driver, 0)).toBe(delay === 3 ? 3_000_000_000n : 'stop')
  }
})

it('adds, maps and caps delays in written order and skips transformations on stop', () => {
  const time = createVirtualClock()
  const increased = fixed(second)
    .limit(1)
    .delay(second)
    .cap(second)
    .mapDelay((d) => d.add(d))
  const driver = increased.driver({ time })
  expect(outcome(driver, 0)).toBe(2_000_000_000n)
  expect(outcome(driver, 0)).toBe('stop')
  expect(outcome(increased.cap(second).driver({ time }), 0)).toBe(1_000_000_000n)
  expect(outcome(fixed(second).delay(second).driver({ time }), 0)).toBe(2_000_000_000n)
})

it('checks input and traversal history before drawing for either predicate', () => {
  const original = jittered(fixed(second), fullJitter())
  for (const schedule of [
    original.while<string>(({ input, recurrences }) => input === 'go' && recurrences === 0),
    original.until<string>(
      ({ input, previousDelay }) => input === 'stop' || previousDelay !== undefined,
    ),
  ]) {
    const time = createVirtualClock()
    const rejected = schedule.driver({ time, random: createScriptedRandom([]) })
    expect(outcome(rejected, 'stop')).toBe('stop')
    expect(outcome(rejected, 'go')).toBe('stop')
    const driver = schedule.driver({ time, random: createScriptedRandom([0.5]) })
    expect(outcome(driver, 'go')).toBe(500_000_000n)
    expect(outcome(driver, 'go')).toBe('stop')
  }
})

it('propagates callback failures and only invalidates the failing traversal', () => {
  const error = new Error('callback failed')
  for (const method of ['while', 'until', 'mapDelay'] as const) {
    const time = createVirtualClock()
    let failing = true
    function check() {
      if (failing) throw error
    }
    const original = fixed(second)
    const schedule =
      method === 'mapDelay'
        ? original.mapDelay((delay) => {
            check()
            return delay
          })
        : original[method](() => {
            check()
            return method === 'while'
          })
    const driver = schedule.driver({ time })
    let caught: unknown
    try {
      driver.next(0)
    } catch (cause) {
      caught = cause
    }
    expect(caught).toBe(error)
    failing = false
    expect(() => driver.next(0)).toThrow('This schedule driver has failed')
    expect(outcome(schedule.driver({ time }), 0)).toBe(1_000_000_000n)
  }
})

it('allows jitter to exceed an earlier cap but respects a final cap', () => {
  const options = { time: createVirtualClock(), random: createScriptedRandom([0.75, 0.75]) }
  const varied = fixed(Duration.seconds(20))
    .cap(Duration.seconds(10))
    .jittered(proportionalJitter(0.2))
  expect(outcome(varied.driver(options), 0)).toBe(11_000_000_000n)
  expect(outcome(varied.cap(Duration.seconds(10)).driver(options), 0)).toBe(10_000_000_000n)
})

it('skips inner initialization when a limit or predicate rejects the first input', () => {
  const schedule = createSchedule(
    ({ random }) => random.next(),
    () => ({ type: 'continue', delay: second }),
  )
  for (const rejected of [
    schedule.limit(0),
    schedule.while(() => false),
    schedule.until(() => true),
  ]) {
    const driver = rejected.driver({ time: createVirtualClock(), random: createScriptedRandom([]) })
    expect(outcome(driver, 0)).toBe('stop')
  }
})

it('measures inner elapsed time from driver creation even before the first accepted input', () => {
  const time = createVirtualClock()
  const driver = fixed(second)
    .limitElapsed(Duration.seconds(3))
    .while(() => true)
    .driver({ time })
  time.advanceBy(Duration.seconds(2))
  expect(outcome(driver, 0)).toBe('stop')
})
