import { describe, expectTypeOf, it } from 'vitest'
import { Duration } from '@resilience/time'
import {
  createSchedule,
  equalJitter,
  exponential,
  fibonacci,
  fixed,
  fullJitter,
  immediate,
  jittered,
  linear,
  proportionalJitter,
  systemRandom,
  type BackoffOptions,
  type ExponentialOptions,
  type Jitter,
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

export function rejectedCombinatorUsage(texts: Schedule<string>): void {
  // @ts-expect-error an intersection accepts only what both sides accept
  fixed(Duration.zero).intersect(texts).driver().next(1)
  // @ts-expect-error a reset does not widen the input a schedule accepts
  texts.resetAfter(Duration.zero).driver().next(1)
  // @ts-expect-error reset predicates are synchronous
  texts.resetWhen(async () => true)
}

describe('Combinator type contract', () => {
  it('requires the input of both sides of an intersection', () => {
    const named = createSchedule(
      () => undefined,
      (_state, { input }: ScheduleContext<{ name: string }>) =>
        input.name === '' ? { type: 'stop' } : { type: 'continue', delay: Duration.zero },
    )
    const counted = immediate().while<{ count: number }>(({ input }) => input.count > 0)
    expectTypeOf(named.intersect(counted)).toEqualTypeOf<
      Schedule<{ name: string } & { count: number }>
    >()
    expectTypeOf(immediate().intersect(immediate())).toEqualTypeOf<Schedule>()
    expectTypeOf(immediate().resetWhen<string>(() => true)).toEqualTypeOf<Schedule<string>>()
    expectTypeOf(named.resetAfter(Duration.zero)).toEqualTypeOf<Schedule<{ name: string }>>()
  })
})

export function rejectedBackoffUsage(delay: Duration): void {
  // @ts-expect-error a linear increment is required
  linear(delay)
  // @ts-expect-error only exponential backoff takes a factor
  fibonacci(delay, { factor: 2 })
  // @ts-expect-error a maximum is an explicit Duration
  exponential(delay, { maximum: 1000 })
}

describe('Backoff type contract', () => {
  it('returns schedules that accept any input', () => {
    expectTypeOf(linear).toEqualTypeOf<
      (initial: Duration, increment: Duration, options?: BackoffOptions) => Schedule
    >()
    expectTypeOf(exponential).toEqualTypeOf<
      (initial: Duration, options?: ExponentialOptions) => Schedule
    >()
    expectTypeOf(fibonacci).toEqualTypeOf<
      (initial: Duration, options?: BackoffOptions) => Schedule
    >()
  })
})

export function rejectedJitterUsage(texts: Schedule<string>): void {
  // @ts-expect-error a proportion is required
  proportionalJitter()
  // @ts-expect-error a jitter is a value rather than its factory
  jittered(texts, fullJitter)
  // @ts-expect-error jitter does not widen the input a schedule accepts
  jittered(texts, fullJitter()).driver().next(1)
}

describe('Jitter type contract', () => {
  it('preserves the input type of the schedule it varies', () => {
    expectTypeOf(jittered<string>).returns.toEqualTypeOf<Schedule<string>>()
    expectTypeOf(jittered(immediate(), equalJitter())).toEqualTypeOf<Schedule>()
    expectTypeOf(fullJitter).toEqualTypeOf<() => Jitter>()
    expectTypeOf(equalJitter).toEqualTypeOf<() => Jitter>()
    expectTypeOf(proportionalJitter).toEqualTypeOf<(proportion: number) => Jitter>()
  })
})
