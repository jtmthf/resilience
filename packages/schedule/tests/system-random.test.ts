import { afterEach, describe, expect, it, vi } from 'vitest'
import { systemRandom, type RandomSource } from '../src/index.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('systemRandom', () => {
  it('supplies varying samples in [0, 1) through the structural RandomSource contract', () => {
    const source: RandomSource = systemRandom
    const samples = Array.from({ length: 1_000 }, () => source.next())
    expect(samples.every((sample) => sample >= 0 && sample < 1)).toBe(true)
    expect(new Set(samples).size).toBeGreaterThan(1)
  })

  it('draws one host sample per call', () => {
    const host = vi.spyOn(Math, 'random').mockReturnValueOnce(0.25).mockReturnValueOnce(0.75)
    expect([systemRandom.next(), systemRandom.next()]).toEqual([0.25, 0.75])
    expect(host).toHaveBeenCalledTimes(2)
  })
})
