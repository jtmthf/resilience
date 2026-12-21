import { describe, expectTypeOf, it } from 'vitest'
import { systemRandom, type RandomSource } from '../src/index.js'
import {
  createScriptedRandom,
  createSeededRandom,
  type ScriptedRandomOptions,
} from '../src/testing.js'

export function rejectedUsage(source: RandomSource): void {
  // @ts-expect-error random sources are synchronous
  const asynchronous: RandomSource = { next: async () => 0.5 }
  asynchronous.next()
  // @ts-expect-error a bare sampling function is not a RandomSource
  const bare: RandomSource = Math.random
  bare.next()
  // @ts-expect-error a seed is required
  createSeededRandom()
  // @ts-expect-error draws take no arguments
  source.next(1)
}

describe('Random source type contract', () => {
  it('exposes one structural contract for production and testing sources', () => {
    expectTypeOf<RandomSource['next']>().toEqualTypeOf<() => number>()
    expectTypeOf(systemRandom).toEqualTypeOf<RandomSource>()
    expectTypeOf(createSeededRandom).toEqualTypeOf<(seed: number | bigint) => RandomSource>()
    expectTypeOf(createScriptedRandom).toEqualTypeOf<
      (samples: readonly number[], options?: ScriptedRandomOptions) => RandomSource
    >()
  })
})
