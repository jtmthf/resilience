import { describe, expectTypeOf, it } from 'vitest'
import { Duration } from '@resilience/time'
import {
  createSchedule,
  fixed,
  immediate,
  systemRandom,
  type RandomSource,
  type Schedule,
  type ScheduleContext,
  type ScheduleDecision,
} from '../src/index.js'
import {
  createScriptedRandom,
  createSeededRandom,
  type ScriptedRandomOptions,
} from '../src/testing.js'

export function rejectedUsage(source: RandomSource): void {
  // @ts-expect-error random sources are synchronous
  const asynchronous: RandomSource = { next: async () => 0.5 }
  asynchronous.next()
  // @ts-expect-error a bare sampling function is not a RandomSource
  const bare: RandomSource = Math.random
  bare.next()
  // @ts-expect-error a seed is required
  createSeededRandom()
  // @ts-expect-error draws take no arguments
  source.next(1)
}

describe('Random source type contract', () => {
  it('exposes one structural contract for production and testing sources', () => {
    expectTypeOf<RandomSource['next']>().toEqualTypeOf<() => number>()
    expectTypeOf(systemRandom).toEqualTypeOf<RandomSource>()
    expectTypeOf(createSeededRandom).toEqualTypeOf<(seed: number | bigint) => RandomSource>()
    expectTypeOf(createScriptedRandom).toEqualTypeOf<
      (samples: readonly number[], options?: ScriptedRandomOptions) => RandomSource
    >()
  })
})

export function rejectedScheduleUsage(texts: Schedule<string>): void {
  // @ts-expect-error a schedule of strings cannot accept arbitrary input
  const widened: Schedule = texts
  widened.driver()
  // @ts-expect-error inputs must match the schedule
  texts.driver().next(1)
  // @ts-expect-error a stop decision carries no delay
  const stop: Extract<ScheduleDecision, { type: 'stop' }> = { type: 'stop', delay: Duration.zero }
  expectTypeOf(stop).toExtend<ScheduleDecision>()
  createSchedule(
    () => 0,
    // @ts-expect-error steps are synchronous
    async () => ({ type: 'stop' }),
  )
  // @ts-expect-error elapsed time needs a monotonic clock
  fixed(Duration.zero).driver({ time: Date })
}

describe('Schedule type contract', () => {
  it('infers state and input, and accepts broader schedules for narrower input', () => {
    const schedule = createSchedule(
      () => ({ total: 0 }),
      (state, { input }: ScheduleContext<number>) => {
        expectTypeOf(state).toEqualTypeOf<{ total: number }>()
        return input > 0 ? { type: 'continue', delay: Duration.zero } : { type: 'stop' }
      },
    )
    expectTypeOf(schedule).toEqualTypeOf<Schedule<number>>()
    expectTypeOf(fixed).toEqualTypeOf<(delay: Duration) => Schedule>()
    expectTypeOf(immediate).toEqualTypeOf<() => Schedule>()
    expectTypeOf<Schedule>().toExtend<Schedule<number>>()
  })
})
