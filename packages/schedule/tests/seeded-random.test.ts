import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RandomSource } from '../src/index.js'
import { createSeededRandom } from '../src/testing.js'

afterEach(() => {
  vi.restoreAllMocks()
})

function draw(source: RandomSource, count: number): number[] {
  return Array.from({ length: count }, () => source.next())
}

// Generated with Sebastiano Vigna's public-domain splitmix64.c, mapping each
// output with (z >> 11) * 0x1.0p-53. Changing a vector is a breaking change.
const referenceSequences: readonly (readonly [seed: bigint, samples: readonly number[]])[] = [
  [
    0n,
    [
      0.8833108082136426, 0.43152799704850997, 0.026433771592597743, 0.9708819781538285,
      0.10634669156721244,
    ],
  ],
  [
    1n,
    [
      0.5665615751722809, 0.7457817572627011, 0.9710027535867962, 0.4443592170557721,
      0.44426470082635805,
    ],
  ],
  [
    1_234_567n,
    [
      0.3500795420214081, 0.17364409667091263, 0.5322073040624192, 0.24900765738229136,
      0.889529490618583,
    ],
  ],
  [
    2n ** 64n - 1n,
    [
      0.8939429202831845, 0.9125972035944532, 0.21948196289526756, 0.4262344494451664,
      0.7055706489695709,
    ],
  ],
]

describe('createSeededRandom', () => {
  it.each(referenceSequences)('replays the published sequence for seed %s', (seed, samples) => {
    expect(draw(createSeededRandom(seed), samples.length)).toEqual(samples)
  })

  it('reads a safe integer number as the same seed as the equal bigint', () => {
    expect(draw(createSeededRandom(1_234_567), 5)).toEqual(draw(createSeededRandom(1_234_567n), 5))
  })

  it.each([-1, -1n, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 2n ** 64n])(
    'rejects the seed %s rather than wrapping or rounding it',
    (seed) => {
      expect(() => createSeededRandom(seed)).toThrow(RangeError)
    },
  )

  it.each([undefined, null, '1', {}])('rejects the non-numeric seed %s', (seed) => {
    // @ts-expect-error seeds must be numbers or bigints
    expect(() => createSeededRandom(seed)).toThrow(TypeError)
  })

  it('advances concurrent sources independently', () => {
    const left = createSeededRandom(0n)
    const right = createSeededRandom(0n)
    const other = createSeededRandom(1n)
    const interleaved = [left.next(), other.next(), left.next(), right.next(), other.next()]
    expect(interleaved).toEqual([
      0.8833108082136426, 0.5665615751722809, 0.43152799704850997, 0.8833108082136426,
      0.7457817572627011,
    ])
  })

  it('never draws host randomness', () => {
    const host = vi.spyOn(Math, 'random')
    draw(createSeededRandom(7), 100)
    expect(host).not.toHaveBeenCalled()
  })
})
