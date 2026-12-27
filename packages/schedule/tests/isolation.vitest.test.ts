import { afterEach, expect, it, vi } from 'vitest'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { createSchedule, fixed, immediate, jittered, proportionalJitter } from '../src/index.js'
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
    (environment) => ({
      random: environment.random,
      nested: [
        immediate().driver(environment),
        jittered(fixed(Duration.seconds(1)), proportionalJitter(0.5)).driver(environment),
      ],
    }),
    ({ random, nested }, { input }) => {
      for (const driver of nested) driver.next(input)
      return { type: 'continue', delay: Duration.nanoseconds(Math.floor(random.next() * 10)) }
    },
  )
  const driver = schedule.driver({ time: createVirtualClock(), random: createSeededRandom(1) })
  for (let recurrence = 0; recurrence < 10; recurrence += 1) driver.next('input')
  for (const spy of host) expect(spy).not.toHaveBeenCalled()
})
