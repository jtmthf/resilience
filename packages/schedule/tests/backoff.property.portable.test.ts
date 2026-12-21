import { assert, array, bigInt, boolean, integer, option, property, record } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  exponential,
  fibonacci,
  linear,
  type BackoffOptions,
  type Schedule,
  type ScheduleDriver,
} from '../src/index.js'

const COUNT = 20
const ns = (quantity: bigint) => Duration.nanoseconds(quantity)
const begin = (schedule: Schedule) => schedule.driver({ time: createVirtualClock() })

function nextDelay(driver: ScheduleDriver<unknown>): bigint {
  const decision = driver.next('input')
  if (decision.type === 'stop') throw new Error('Backoff must permit every recurrence')
  return decision.delay.nanoseconds
}

function delays(schedule: Schedule, count = COUNT): bigint[] {
  const driver = begin(schedule)
  return Array.from({ length: count }, () => nextDelay(driver))
}

const positive = bigInt({ min: 1n, max: 10n ** 15n })
/** Factors from 1.001 through 10, kept in thousandths so that tests can check them exactly. */
const thousandths = integer({ min: 1001, max: 10_000 })

/** Any strategy, along with a function to define it with or without a maximum. */
const strategies = record({
  strategy: integer({ min: 0, max: 2 }),
  initial: positive,
  increment: positive,
  factor: thousandths.map((value) => value / 1000),
}).map(({ strategy, initial, increment, factor }) => ({
  initial,
  define: (options?: BackoffOptions) =>
    strategy === 0
      ? linear({ ...options, initial: ns(initial), increment: ns(increment) })
      : strategy === 1
        ? exponential(ns(initial), { ...options, factor })
        : fibonacci(ns(initial), options),
}))

describe('Backoff properties', () => {
  it('spaces linear delays by exactly the increment', async () => {
    await assert(
      property(positive, positive, (initial, increment) => {
        const values = delays(linear({ initial: ns(initial), increment: ns(increment) }))
        values.forEach((value, index) => {
          expect(value).toBe(initial + BigInt(index) * increment)
        })
      }),
    )
  })

  it('emits the least whole nanosecond at or above each exact exponential term', async () => {
    await assert(
      property(positive, thousandths, (initial, factor) => {
        const values = delays(exponential(ns(initial), { factor: factor / 1000 }))
        values.forEach((value, index) => {
          const scale = 1000n ** BigInt(index)
          const term = initial * BigInt(factor) ** BigInt(index)
          expect(value * scale >= term && (value - 1n) * scale < term).toBe(true)
        })
      }),
    )
  })

  it('makes each Fibonacci delay the sum of the two before it', async () => {
    await assert(
      property(positive, (initial) => {
        const values = delays(fibonacci(ns(initial)))
        expect(values.slice(0, 2)).toEqual([initial, initial])
        for (let index = 2; index < COUNT; index += 1) {
          expect(values[index]).toBe((values[index - 1] ?? 0n) + (values[index - 2] ?? 0n))
        }
      }),
    )
  })

  it('follows the uncapped progression until it saturates, then repeats the maximum', async () => {
    await assert(
      property(
        strategies,
        bigInt({ min: 0n, max: 10n ** 18n }),
        ({ initial, define }, headroom) => {
          const maximum = initial + headroom
          const expected = delays(define()).map((value) => (value < maximum ? value : maximum))
          expect(delays(define({ maximum: ns(maximum) }))).toEqual(expected)
        },
      ),
    )
  })

  it('advances interleaved drivers of one definition independently', async () => {
    await assert(
      property(
        strategies,
        option(positive),
        array(boolean(), { maxLength: 2 * COUNT }),
        // oxlint-disable-next-line max-params -- fast-check passes one argument per generator.
        ({ initial, define }, headroom, turns) => {
          const maximum = headroom === null ? undefined : ns(initial + headroom)
          const schedule = define({ maximum })
          const expected = delays(schedule, 2 * COUNT)
          const left = { driver: begin(schedule), values: [] as bigint[] }
          const right = { driver: begin(schedule), values: [] as bigint[] }
          for (const turn of turns) {
            const { driver, values } = turn ? left : right
            values.push(nextDelay(driver))
          }
          for (const { values } of [left, right]) {
            expect(values).toEqual(expected.slice(0, values.length))
          }
        },
      ),
    )
  })
})
