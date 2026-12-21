import { describe, expect, it } from '@fixture/test-runner'
import { systemRandom, type RandomSource } from '../src/index.js'

describe('systemRandom', () => {
  it('supplies varying samples in [0, 1) through the structural RandomSource contract', () => {
    const source: RandomSource = systemRandom
    const samples = Array.from({ length: 1_000 }, () => source.next())
    expect(samples.every((sample) => sample >= 0 && sample < 1)).toBe(true)
    expect(new Set(samples).size).toBeGreaterThan(1)
  })
})
