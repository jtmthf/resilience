import { expect, it } from '@fixture/test-runner'
import { createVirtualClock } from '@resilience/time/testing'
import { createSchedule, exponential, fixed, fullJitter, type Schedule } from '../src/index.js'
import { delays, ms } from './helpers.js'

it('knows which schedules decide the same however much time passes', () => {
  const ignoring = [
    fixed('1s'),
    fixed('1s').limit(2),
    exponential('1s').cap('5s').jittered(fullJitter()),
  ]
  const measuring: Schedule[] = [
    fixed('1s').limitElapsed('1m'),
    fixed('1s').resetAfter('1m'),
    fixed('1s').while(() => true),
    createSchedule(
      () => undefined,
      () => ({ type: 'stop' }),
    ),
  ]
  expect(ignoring.map(({ ignoresElapsed }) => ignoresElapsed)).toEqual([true, true, true])
  expect(measuring.map(({ ignoresElapsed }) => ignoresElapsed)).toEqual([
    false,
    false,
    false,
    false,
  ])
})

it('never reads the clock of a schedule that ignores it', () => {
  const clock = createVirtualClock()
  let readings = 0
  const time = {
    monotonicNow() {
      readings++
      return clock.monotonicNow()
    },
  }
  fixed('1s').driver({ time }).next(undefined)
  expect(readings).toBe(0)
  fixed('1s').limitElapsed('1m').driver({ time }).next(undefined)
  expect(readings).toBe(2)
})

it('starts every traversal of a fixed schedule afresh', () => {
  const schedule = fixed(ms(5)).limit(2)
  const expected = [ms(5).nanoseconds, ms(5).nanoseconds]
  expect(delays(schedule, 2)).toEqual(expected)
  expect(delays(schedule, 2)).toEqual(expected)
})
