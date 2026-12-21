import { array, assert, bigInt, constantFrom, option, property, tuple } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration, WallClockInstant } from '../src/index.js'
import { createVirtualClock } from '../src/testing.js'

const signed = bigInt({ min: -(2n ** 80n), max: 2n ** 80n })
const nonNegative = bigInt({ min: 0n, max: 2n ** 80n })
const relation = constantFrom<'past' | 'equal' | 'future'>('past', 'equal', 'future')

const gaps = array(
  tuple(bigInt({ min: 0n, max: 8n }), option(bigInt({ min: 0n, max: 32n }), { nil: undefined })),
  { minLength: 1, maxLength: 8 },
)
const finalElapsed = bigInt({ min: 0n, max: 64n })

describe('Deadline.at properties', () => {
  it('anchors a wall target to the monotonic clock across wall corrections and elapsed time', async () => {
    await assert(
      property(
        signed,
        nonNegative,
        nonNegative,
        relation,
        signed,
        nonNegative,
        // oxlint-disable-next-line max-params -- fast-check passes one argument per generator.
        (initialWall, initialMonotonic, distance, position, wallCorrection, elapsed) => {
          const clock = createVirtualClock({
            wall: WallClockInstant.fromEpochNanoseconds(initialWall),
            monotonic: Duration.nanoseconds(initialMonotonic),
          })
          const offset = position === 'past' ? -distance : position === 'future' ? distance : 0n
          const target = WallClockInstant.fromEpochNanoseconds(initialWall + offset)

          const deadline = Deadline.at(target, clock)
          const initialBudget = position === 'future' ? distance : 0n

          expect(deadline.remaining()?.equals(Duration.nanoseconds(initialBudget))).toBe(true)
          expect(clock.pendingTimerCount).toBe(0)

          clock.setWallClock(WallClockInstant.fromEpochNanoseconds(initialWall + wallCorrection))
          expect(deadline.remaining()?.equals(Duration.nanoseconds(initialBudget))).toBe(true)
          expect(clock.pendingTimerCount).toBe(0)

          clock.advanceBy(Duration.nanoseconds(elapsed))
          const expectedRemaining = initialBudget > elapsed ? initialBudget - elapsed : 0n
          expect(deadline.remaining()?.equals(Duration.nanoseconds(expectedRemaining))).toBe(true)
          expect(clock.pendingTimerCount).toBe(0)
        },
      ),
    )
  })
})

describe('Deadline.constrain nesting properties', () => {
  it('clamps a chain of deadlines to the earliest finite target across elapsed time', async () => {
    await assert(
      // oxlint-disable-next-line max-params -- fast-check passes one argument per generator.
      property(nonNegative, gaps, finalElapsed, (initialMonotonic, entries, elapsed) => {
        const clock = createVirtualClock({
          monotonic: Duration.nanoseconds(initialMonotonic),
        })
        let now = initialMonotonic
        let combined = Deadline.never
        let expectedTarget: bigint | undefined

        const expectMatchesModel = () => {
          expect(combined.isUnlimited).toBe(expectedTarget === undefined)
          if (expectedTarget === undefined) {
            expect(combined.remaining()).toBeUndefined()
          } else {
            const expectedRemaining = expectedTarget > now ? expectedTarget - now : 0n
            expect(combined.remaining()?.nanoseconds).toBe(expectedRemaining)
          }
          expect(clock.pendingTimerCount).toBe(0)
        }

        for (const [gap, budget] of entries) {
          clock.advanceBy(Duration.nanoseconds(gap))
          now += gap
          const child =
            budget === undefined
              ? Deadline.never
              : Deadline.after(Duration.nanoseconds(budget), clock)
          combined = combined.constrain(child)
          if (budget !== undefined) {
            const candidate = now + budget
            expectedTarget =
              expectedTarget === undefined || candidate < expectedTarget
                ? candidate
                : expectedTarget
          }
          expectMatchesModel()
        }

        clock.advanceBy(Duration.nanoseconds(elapsed))
        now += elapsed
        expectMatchesModel()
      }),
    )
  })
})
