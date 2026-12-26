import { assert, bigInt, property } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import {
  createMonotonicTimeline,
  Duration,
  MonotonicInstant,
  WallClockInstant,
} from '../src/index.js'

const signed = bigInt({ min: -(2n ** 100n), max: 2n ** 100n })
const nanoseconds = bigInt({ min: 0n, max: 2n ** 100n })

function compare(left: bigint, right: bigint): -1 | 0 | 1 {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

describe('Instant arithmetic properties', () => {
  it('round-trips wall-clock Duration arithmetic', async () => {
    await assert(
      property(signed, nanoseconds, (epoch, delta) => {
        const instant = WallClockInstant.fromEpochNanoseconds(epoch)
        const shifted = instant.add(Duration.nanoseconds(delta))
        expect(shifted.subtract(Duration.nanoseconds(delta)).equals(instant)).toBe(true)
        expect(shifted.epochNanoseconds).toBe(epoch + delta)
      }),
    )
  })

  it('measures wall-clock differences by exact epoch subtraction', async () => {
    await assert(
      property(signed, signed, (left, right) => {
        const earlier = WallClockInstant.fromEpochNanoseconds(left)
        const later = WallClockInstant.fromEpochNanoseconds(right)
        const expected = compare(left, right)
        expect(WallClockInstant.compare(earlier, later)).toBe(expected)
        if (left <= right) {
          expect(later.since(earlier).nanoseconds).toBe(right - left)
        } else {
          expect(() => later.since(earlier)).toThrow(RangeError)
        }
      }),
    )
  })

  it('measures monotonic differences on one timeline', async () => {
    await assert(
      property(nanoseconds, nanoseconds, (left, right) => {
        const timeline = createMonotonicTimeline()
        const earlier = timeline.instant(left)
        const later = timeline.instant(right)
        const expected = compare(left, right)
        expect(MonotonicInstant.compare(earlier, later)).toBe(expected)
        if (left <= right) {
          expect(later.since(earlier).nanoseconds).toBe(right - left)
        } else {
          expect(() => later.since(earlier)).toThrow(RangeError)
        }
      }),
    )
  })
})
