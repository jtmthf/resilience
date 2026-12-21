import { afterEach, expect, it, vi } from 'vitest'
import { Duration, WallClockInstant } from '../src/index.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('checks availability on use and keeps values usable when Temporal is absent', () => {
  vi.stubGlobal('Temporal', undefined)

  expect(() => Duration.fromTemporal({} as never)).toThrow(/Temporal is not available/)
  expect(() => Duration.seconds(1).toTemporal()).toThrow(/Temporal is not available/)
  expect(() => WallClockInstant.fromTemporal({} as never)).toThrow(/Temporal is not available/)
  expect(() => WallClockInstant.fromEpochNanoseconds(0n).toTemporal()).toThrow(
    /Temporal is not available/,
  )

  expect(Duration.seconds(1).add(Duration.seconds(2)).nanoseconds).toBe(3_000_000_000n)
  expect(
    WallClockInstant.fromEpochNanoseconds(1_000n).add(Duration.nanoseconds(500)).epochNanoseconds,
  ).toBe(1_500n)
})
