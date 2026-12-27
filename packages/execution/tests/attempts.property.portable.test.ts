import { array, assert, constantFrom, integer, property, record } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { AttemptDelivery, type SettledAttempt } from '../src/attempts.js'
import type { Classification } from '../src/index.js'

const GROUPS = 3

const classification: Classification = {
  retryability: 'unknown',
  completionCertainty: 'unknown',
  healthImpact: 'unknown',
}

/** Attempts in the order they finished, each with the group and turn in which it is delivered. */
const deliveries = array(
  record({
    result: constantFrom<'success' | 'refusal' | 'failure'>('success', 'refusal', 'failure'),
    group: integer({ min: 0, max: GROUPS - 1 }),
    turn: integer(),
  }),
  { maxLength: 8 },
)

function settled(
  result: 'success' | 'refusal' | 'failure',
  position: number,
): SettledAttempt<string> {
  if (result === 'failure') {
    return {
      position,
      outcome: { kind: 'failure', error: 'lost', failureSource: 'application', classification },
    }
  }
  // A refusal is a successful response that classification marks as a failure.
  return {
    position,
    outcome: {
      kind: 'success',
      value: result,
      classification:
        result === 'refusal' ? { ...classification, failureCategory: 'refused' } : classification,
    },
  }
}

describe('Attempt delivery properties', () => {
  it('reports the first success or else the last result, in any order and grouping', async () => {
    await assert(
      property(deliveries, (inputs) => {
        const finished = inputs.map(({ result, group, turn }, index) => ({
          attempt: settled(result, index + 1),
          result,
          group,
          turn,
        }))
        const expected = finished.find(({ result }) => result === 'success') ?? finished.at(-1)

        const combined = new AttemptDelivery<string>(undefined)
        const groups = Array.from({ length: GROUPS }, () => new AttemptDelivery<string>(undefined))
        const enclosing = new AttemptDelivery<string>(undefined)
        const nested = new AttemptDelivery(enclosing)
        for (const { attempt, group } of [...finished].sort((a, b) => a.turn - b.turn)) {
          groups[group]?.receive(attempt)
          nested.receive(attempt)
        }
        for (const { result } of groups) if (result) combined.receive(result)

        for (const { result } of [combined, nested, enclosing]) {
          expect(result).toBe(expected?.attempt)
        }
      }),
    )
  })
})
