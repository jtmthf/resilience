import { afterEach, expect, it, vi } from 'vitest'
import { systemRandom } from '../src/index.js'
import { createSeededRandom, createScriptedRandom } from '../src/testing.js'

afterEach(() => vi.restoreAllMocks())

it('never draws host randomness', () => {
  const host = vi.spyOn(Math, 'random')
  const source = createSeededRandom(7)
  for (let i = 0; i < 100; i++) source.next()
  expect(host).not.toHaveBeenCalled()
})

it('never draws host randomness, even when exhausted', () => {
  const host = vi.spyOn(Math, 'random')
  const source = createScriptedRandom([0.5])
  source.next()
  expect(() => source.next()).toThrow(Error)
  expect(host).not.toHaveBeenCalled()
})

it('draws one host sample per call', () => {
  const host = vi.spyOn(Math, 'random').mockReturnValueOnce(0.25).mockReturnValueOnce(0.75)
  expect([systemRandom.next(), systemRandom.next()]).toEqual([0.25, 0.75])
  expect(host).toHaveBeenCalledTimes(2)
})
