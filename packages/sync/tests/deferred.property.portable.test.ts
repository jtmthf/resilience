import { array, assert, boolean, constant, integer, oneof, property, record } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { Deferred } from '../src/index.js'

type Outcome =
  | { readonly kind: 'resolved'; readonly value: number }
  | { readonly kind: 'rejected'; readonly reason: number }

const attempt = oneof(
  record({ type: constant('resolve'), value: integer() }),
  record({ type: constant('reject'), reason: integer() }),
)

describe('Deferred promise properties', () => {
  it('keeps the first outcome and rejects every later attempt across random transitions', async () => {
    await assert(
      property(array(attempt, { maxLength: 30 }), async (attempts) => {
        const deferred = new Deferred<number>()
        let expected: Outcome | undefined
        for (const action of attempts) {
          const wins = expected === undefined
          if (action.type === 'resolve') {
            expect(deferred.resolve(action.value)).toBe(wins)
            if (wins) expected = { kind: 'resolved', value: action.value }
          } else {
            expect(deferred.reject(action.reason)).toBe(wins)
            if (wins) expected = { kind: 'rejected', reason: action.reason }
          }
          expect(deferred.resolved).toBe(expected !== undefined)
        }
        if (expected === undefined) return
        const result = await deferred.promise.then(
          (value) => ({ failed: false as const, value }),
          (reason: unknown) => ({ failed: true as const, reason }),
        )
        if (expected.kind === 'resolved') {
          expect(result).toEqual({ failed: false, value: expected.value })
        } else {
          expect(result).toEqual({ failed: true, reason: expected.reason })
        }
      }),
    )
  })

  it('adopts a pending promise immediately and follows its eventual outcome', async () => {
    await assert(
      property(boolean(), integer(), (fulfills, value) => {
        const source = Promise.withResolvers<number>()
        const deferred = new Deferred<number>()
        expect(deferred.resolve(source.promise)).toBe(true)
        expect(deferred.resolved).toBe(true)
        expect(deferred.resolve(value + 1)).toBe(false)
        expect(deferred.reject(value + 2)).toBe(false)
        if (fulfills) source.resolve(value)
        else source.reject(value)
        return deferred.promise.then(
          (result) => {
            expect(fulfills).toBe(true)
            expect(result).toBe(value)
          },
          (reason: unknown) => {
            expect(fulfills).toBe(false)
            expect(reason).toBe(value)
          },
        )
      }),
    )
  })
})
