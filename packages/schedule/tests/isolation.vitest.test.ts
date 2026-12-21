import { afterEach, expect, it, vi } from 'vitest'
import { Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import { createSchedule } from '../src/index.js'
import { createSeededRandom } from '../src/testing.js'

afterEach(() => vi.restoreAllMocks())

it('traverses a schedule without host time, randomness or timers', () => {
  const host = [
    vi.spyOn(Math, 'random'),
    vi.spyOn(Date, 'now'),
    vi.spyOn(performance, 'now'),
    vi.spyOn(globalThis, 'setTimeout'),
  ]
  const schedule = createSchedule(
    ({ random }) => random,
    (random) => ({ type: 'continue', delay: Duration.nanoseconds(Math.floor(random.next() * 10)) }),
  )
  const driver = schedule.driver({ time: createVirtualClock(), random: createSeededRandom(1) })
  for (let recurrence = 0; recurrence < 10; recurrence += 1) driver.next('input')
  for (const spy of host) expect(spy).not.toHaveBeenCalled()
})
