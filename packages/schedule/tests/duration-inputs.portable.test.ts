import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  decorrelated,
  decorrelatedJitter,
  exponential,
  fibonacci,
  fixed,
  linear,
  type Schedule,
} from '../src/index.js'
import { createScriptedRandom } from '../src/testing.js'
import { nextDelayInNanoseconds } from './helpers.js'

function delays(schedule: Schedule, count: number): bigint[] {
  const driver = schedule.driver({ time: createVirtualClock() })
  return Array.from({ length: count }, () => {
    const decision = driver.next('input')
    if (decision.type === 'stop') throw new Error('Backoff must permit every recurrence')
    return decision.delay.nanoseconds
  })
}

describe('duration string inputs', () => {
  it('parses fixed interval strings at construction', () => {
    const time = createVirtualClock()
    const driver = fixed('1s 500ms').driver({ time })
    expect(nextDelayInNanoseconds(driver, 'input')).toBe(Duration.milliseconds(1500).nanoseconds)
    const zero = fixed('0s').driver({ time }).next('input')
    expect(zero.type === 'continue' && zero.delay.nanoseconds).toBe(0n)
  })

  it('treats backoff duration strings like equivalent Duration values', () => {
    expect(delays(linear({ initial: '100ms', increment: '25ms', maximum: '180ms' }), 5)).toEqual(
      delays(
        linear({
          initial: Duration.milliseconds(100),
          increment: Duration.milliseconds(25),
          maximum: Duration.milliseconds(180),
        }),
        5,
      ),
    )
    expect(delays(exponential('100ms', { factor: 3, maximum: '400ms' }), 5)).toEqual(
      delays(
        exponential(Duration.milliseconds(100), {
          factor: 3,
          maximum: Duration.milliseconds(400),
        }),
        5,
      ),
    )
    expect(delays(fibonacci('100ms', { maximum: '400ms' }), 6)).toEqual(
      delays(fibonacci(Duration.milliseconds(100), { maximum: Duration.milliseconds(400) }), 6),
    )
    expect(delays(linear({ initial: '100ms', increment: '100ms', maximum: '100ms' }), 3)).toEqual([
      100_000_000n,
      100_000_000n,
      100_000_000n,
    ])
  })

  it('treats decorrelated duration strings like equivalent Duration values', () => {
    const samples = [0.5, 0.5, 0.5, 0.5]
    const fromDurations = decorrelated(Duration.milliseconds(100), {
      maximum: Duration.milliseconds(400),
    })
    const fromStrings = decorrelated('100ms', { maximum: '400ms' })
    for (const schedule of [fromDurations, fromStrings]) {
      const driver = schedule.driver({
        time: createVirtualClock(),
        random: createScriptedRandom(samples),
      })
      expect(Array.from({ length: 4 }, () => nextDelayInNanoseconds(driver, 0))).toEqual([
        200_000_000n,
        350_000_000n,
        400_000_000n,
        400_000_000n,
      ])
    }
    const jitter = decorrelatedJitter('100ms', { maximum: '400ms' })
    const varied = jitter.vary({
      delay: Duration.milliseconds(100),
      random: createScriptedRandom([0.5]),
      previousDelay: Duration.milliseconds(100),
    })
    expect(varied.nanoseconds).toBe(200_000_000n)
  })

  it('normalizes duration strings in combinators', () => {
    const time = createVirtualClock()
    const fromStrings = fixed('1s').delay('500ms').cap('1s').limitElapsed('10s').resetAfter('1m')
    const fromDurations = fixed(Duration.seconds(1))
      .delay(Duration.milliseconds(500))
      .cap(Duration.seconds(1))
      .limitElapsed(Duration.seconds(10))
      .resetAfter(Duration.minutes(1))
    expect(nextDelayInNanoseconds(fromStrings.driver({ time }), 0)).toBe(1_000_000_000n)
    expect(nextDelayInNanoseconds(fromDurations.driver({ time }), 0)).toBe(1_000_000_000n)

    const limited = fixed('1s').limitElapsed('0s').driver({ time })
    expect(nextDelayInNanoseconds(limited, 0)).toBe('stop')
    expect(() => fixed('1s').delay('nonsense')).toThrow(RangeError)
    expect(() => fixed('1s').cap('nonsense')).toThrow(RangeError)
    expect(() => fixed('1s').limitElapsed('nonsense')).toThrow(RangeError)
    expect(() => fixed('1s').resetAfter('nonsense')).toThrow(RangeError)
  })

  it('rejects invalid strings at construction', () => {
    const invalid = ['nonsense', '', '-1s', '100', 'PT']
    for (const value of invalid) {
      expect(() => fixed(value)).toThrow(RangeError)
      expect(() => linear({ initial: value, increment: '1ms' })).toThrow(RangeError)
      expect(() => linear({ initial: '1ms', increment: value })).toThrow(RangeError)
      expect(() => linear({ initial: '1ms', increment: '1ms', maximum: value })).toThrow(RangeError)
      expect(() => exponential(value)).toThrow(RangeError)
      expect(() => exponential('1ms', { maximum: value })).toThrow(RangeError)
      expect(() => fibonacci(value)).toThrow(RangeError)
      expect(() => fibonacci('1ms', { maximum: value })).toThrow(RangeError)
      expect(() => decorrelated(value, { maximum: '1ms' })).toThrow(RangeError)
      expect(() => decorrelated('1ms', { maximum: value })).toThrow(RangeError)
      expect(() => decorrelatedJitter(value, { maximum: '1ms' })).toThrow(RangeError)
      expect(() => decorrelatedJitter('1ms', { maximum: value })).toThrow(RangeError)
    }
  })

  it('rejects bare numbers with a type error', () => {
    const bare: unknown = 100
    for (const create of [
      () => fixed(bare as string),
      () => linear({ initial: bare as string, increment: '1ms' }),
      () => linear({ initial: '1ms', increment: bare as string }),
      () => linear({ initial: '1ms', increment: '1ms', maximum: bare as string }),
      () => exponential(bare as string),
      () => exponential('1ms', { maximum: bare as string }),
      () => fibonacci(bare as string),
      () => fibonacci('1ms', { maximum: bare as string }),
      () => decorrelated(bare as string, { maximum: '1ms' }),
      () => decorrelated('1ms', { maximum: bare as string }),
      () => decorrelatedJitter(bare as string, { maximum: '1ms' }),
      () => decorrelatedJitter('1ms', { maximum: bare as string }),
      () => fixed('1s').delay(bare as string),
      () => fixed('1s').cap(bare as string),
      () => fixed('1s').limitElapsed(bare as string),
      () => fixed('1s').resetAfter(bare as string),
    ]) {
      expect(create).toThrow(new TypeError('Expected a Duration or string, received number'))
    }
  })

  it('preserves each constructor’s positive and maximum rules for strings', () => {
    for (const create of [
      () => linear({ initial: '0s', increment: '1ms' }),
      () => exponential('0s'),
      () => fibonacci('0s'),
    ]) {
      expect(create).toThrow(new RangeError('Initial delay must be positive, received PT0S'))
    }
    expect(() => linear({ initial: '1ms', increment: '0s' })).toThrow(
      new RangeError('Increment must be positive, received PT0S'),
    )
    expect(() => decorrelated('0s', { maximum: '1ms' })).toThrow(RangeError)
    expect(() => decorrelatedJitter('0s', { maximum: '1ms' })).toThrow(RangeError)
    expect(() => exponential('100ms', { maximum: '99ms' })).toThrow(
      new RangeError('Maximum delay must be at least the initial delay PT0.1S, received PT0.099S'),
    )
    expect(() => fibonacci('100ms', { maximum: '99ms' })).toThrow(RangeError)
    expect(() => linear({ initial: '100ms', increment: '1ms', maximum: '99ms' })).toThrow(
      RangeError,
    )
    expect(() => decorrelated('100ms', { maximum: '99ms' })).toThrow(RangeError)
  })
})
