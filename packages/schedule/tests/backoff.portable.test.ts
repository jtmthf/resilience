import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import { exponential, fibonacci, linear, type Schedule } from '../src/index.js'
import { ms } from './helpers.js'

/** The first delays of a fresh traversal, in nanoseconds. */
function delays(schedule: Schedule, count: number): bigint[] {
  const driver = schedule.driver({ time: createVirtualClock() })
  return Array.from({ length: count }, () => {
    const decision = driver.next('input')
    if (decision.type === 'stop') throw new Error('Backoff must permit every recurrence')
    return decision.delay.nanoseconds
  })
}

const inMilliseconds = (values: number[]) => values.map((value) => ms(value).nanoseconds)

describe('linear backoff', () => {
  it('adds the increment to each successive delay', () => {
    expect(delays(linear({ initial: ms(100), increment: ms(100) }), 6)).toEqual(
      inMilliseconds([100, 200, 300, 400, 500, 600]),
    )
    expect(delays(linear({ initial: ms(100), increment: ms(25) }), 3)).toEqual(
      inMilliseconds([100, 125, 150]),
    )
  })
})

describe('exponential backoff', () => {
  it('doubles each successive delay by default', () => {
    expect(delays(exponential(ms(100)), 6)).toEqual(
      inMilliseconds([100, 200, 400, 800, 1600, 3200]),
    )
  })

  it('rounds each mathematical term up without compounding earlier rounding', () => {
    // 1.5^n is 1, 1.5, 2.25, 3.375, 5.0625, 7.59375, 11.390625.
    expect(delays(exponential(Duration.nanoseconds(1), { factor: 1.5 }), 7)).toEqual([
      1n,
      2n,
      3n,
      4n,
      6n,
      8n,
      12n,
    ])
  })

  it('reads the factor by its shortest decimal representation', () => {
    // The binary value of 1.1 is slightly larger, which would round up by an extra nanosecond.
    expect(delays(exponential(ms(100), { factor: 1.1 }), 4)).toEqual([
      100_000_000n,
      110_000_000n,
      121_000_000n,
      133_100_000n,
    ])
    const nanosecond = Duration.nanoseconds(1)
    expect(delays(exponential(nanosecond, { factor: 2.5e21 }), 3)).toEqual([
      1n,
      25n * 10n ** 20n,
      625n * 10n ** 40n,
    ])
    expect(delays(exponential(nanosecond, { factor: 1 + Number.EPSILON }), 3)).toEqual([1n, 2n, 2n])
  })
})

describe('fibonacci backoff', () => {
  it('emits the initial delay twice, then the sum of the two preceding delays', () => {
    expect(delays(fibonacci(ms(100)), 6)).toEqual(inMilliseconds([100, 100, 200, 300, 500, 800]))
  })
})

describe('backoff validation', () => {
  const strategies: [string, (initial: Duration) => Schedule][] = [
    ['linear', (initial) => linear({ initial, increment: ms(1) })],
    ['exponential', (initial) => exponential(initial)],
    ['fibonacci', (initial) => fibonacci(initial)],
  ]

  it.each(strategies)('requires the initial %s delay to be a positive Duration', (_, create) => {
    expect(() => create(Duration.zero)).toThrow(
      new RangeError('Initial delay must be positive, received PT0S'),
    )
    const unitless: unknown = 100
    expect(() => create(unitless as Duration)).toThrow(
      new TypeError('Expected a Duration or string, received number'),
    )
  })

  it('rejects a linear increment that is not a positive Duration', () => {
    expect(() => linear({ initial: ms(100), increment: Duration.zero })).toThrow(
      new RangeError('Increment must be positive, received PT0S'),
    )
    // @ts-expect-error increments are Durations or duration strings
    expect(() => linear({ initial: ms(100), increment: 100 })).toThrow(
      new TypeError('Expected a Duration or string, received number'),
    )
  })

  it.each([1, 0.5, 0, -2, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects the exponential factor %s',
    (factor) => {
      expect(() => exponential(ms(100), { factor })).toThrow(
        new RangeError(`Exponential factor must be finite and greater than 1, received ${factor}`),
      )
    },
  )

  it('rejects an exponential factor that is not a number', () => {
    // @ts-expect-error factors are numbers
    expect(() => exponential(ms(100), { factor: '2' })).toThrow(
      new TypeError('Expected an exponential factor as a number, received string'),
    )
  })
})

describe('backoff maximum', () => {
  it('saturates at the maximum, whether or not a term lands on it', () => {
    const maximum = ms(400)
    expect(delays(linear({ initial: ms(100), increment: ms(200), maximum }), 5)).toEqual(
      inMilliseconds([100, 300, 400, 400, 400]),
    )
    expect(delays(exponential(ms(100), { maximum }), 5)).toEqual(
      inMilliseconds([100, 200, 400, 400, 400]),
    )
    expect(delays(exponential(ms(100), { factor: 3, maximum }), 5)).toEqual(
      inMilliseconds([100, 300, 400, 400, 400]),
    )
    expect(delays(fibonacci(ms(100), { maximum }), 6)).toEqual(
      inMilliseconds([100, 100, 200, 300, 400, 400]),
    )
  })

  it('stays saturated without growing the terms behind it', () => {
    // Without saturation the last term would need over 100 million bits, more than JavaScriptCore
    // allows in a bigint and slow to reach elsewhere.
    const maximum = ms(400)
    const factor = Number.MAX_VALUE
    const values = delays(exponential(ms(100), { factor, maximum }), 100_000)
    expect(values[0]).toBe(ms(100).nanoseconds)
    expect(values.slice(1).every((value) => value === maximum.nanoseconds)).toBe(true)
  })

  it('accepts a maximum equal to the initial delay', () => {
    const maximum = ms(100)
    for (const schedule of [
      linear({ initial: ms(100), increment: ms(1), maximum }),
      exponential(ms(100), { maximum }),
      fibonacci(ms(100), { maximum }),
    ]) {
      expect(delays(schedule, 3)).toEqual(inMilliseconds([100, 100, 100]))
    }
  })

  it('rejects a maximum that is below the initial delay or not a Duration', () => {
    const strategies = [
      (maximum: Duration) => linear({ initial: ms(100), increment: ms(1), maximum }),
      (maximum: Duration) => exponential(ms(100), { maximum }),
      (maximum: Duration) => fibonacci(ms(100), { maximum }),
    ]
    const unitless: unknown = 400
    for (const create of strategies) {
      expect(() => create(ms(99))).toThrow(
        new RangeError(
          'Maximum delay must be at least the initial delay PT0.1S, received PT0.099S',
        ),
      )
      expect(() => create(unitless as Duration)).toThrow(
        new TypeError('Expected a Duration or string, received number'),
      )
    }
  })
})
