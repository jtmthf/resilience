// ES-only consumers can compose the public packages without host ambient types.
import { joinTokens } from '@fixture/alpha'
import { summarizeTokens } from '@fixture/beta'
import { createCancellationScope, withCancellationScope } from '@resilience/cancellation'
import {
  createSchedule,
  fixed,
  systemRandom,
  type RandomSource,
  type Schedule,
  type ScheduleContext,
} from '@resilience/schedule'
import { createScriptedRandom, createSeededRandom } from '@resilience/schedule/testing'
import { Deadline, Duration, WallClockInstant, type Clock } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'

export const tokens: string = summarizeTokens([joinTokens(['hello'])])
export const sources: RandomSource[] = [
  systemRandom,
  createSeededRandom(1),
  createScriptedRandom([0]),
]
const budget = Duration.hours(1).add(Duration.minutes(30))
const time = createVirtualClock()
export const clock: Clock = time
const deadline = Deadline.after(budget, clock)
const parent = createCancellationScope({ deadline, time })
export const result: Promise<number> = withCancellationScope(() => 1, { parent })
export const schedule: Schedule<string> = createSchedule(
  (traversal) => fixed(budget).driver(traversal),
  (inner, { input }: ScheduleContext<string>) => inner.next(input),
)
schedule.driver({ time, random: createSeededRandom(1) }).next('input')
time.advanceBy(budget)
parent.dispose()

// @ts-expect-error Temporal declarations are absent in an ES-only program
budget.toTemporal()
// @ts-expect-error Temporal declarations are absent in an ES-only program
WallClockInstant.fromTemporal({})
// @ts-expect-error only explicitly exported subpaths are accessible
export type PrivateModule = typeof import('@resilience/time/dist/index.js')
