import { assert, bigInt, integer, property } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { createSeededRandom } from '../src/testing.js'

const seeds = bigInt({ min: 0n, max: 2n ** 64n - 1n })

describe('Seeded random properties', () => {
  it('draws 53-bit samples in [0, 1) for every seed', async () => {
    await assert(
      property(seeds, (seed) => {
        const source = createSeededRandom(seed)
        for (let draw = 0; draw < 20; draw += 1) {
          const sample = source.next()
          expect(sample >= 0 && sample < 1).toBe(true)
          expect(Number.isInteger(sample * 2 ** 53)).toBe(true)
        }
      }),
    )
  })

  it('replays a seed regardless of how far another source has advanced', async () => {
    await assert(
      property(seeds, integer({ min: 0, max: 20 }), (seed, lead) => {
        const first = createSeededRandom(seed)
        const samples = Array.from({ length: 20 }, () => first.next())
        const ahead = createSeededRandom(seed)
        for (let draw = 0; draw < lead; draw += 1) {
          ahead.next()
        }
        const replay = createSeededRandom(seed)
        expect(Array.from({ length: 20 }, () => replay.next())).toEqual(samples)
      }),
    )
  })
})
