import { afterEach, describe, expect, it, vi } from 'vitest'
import { createScriptedRandom } from '../src/testing.js'

afterEach(() => {
  vi.restoreAllMocks()
})

const largestSample = 1 - 2 ** -53

describe('createScriptedRandom', () => {
  it('replays boundary samples exactly and in order', () => {
    const source = createScriptedRandom([0, Number.MIN_VALUE, 0.5, largestSample])
    expect([source.next(), source.next(), source.next(), source.next()]).toEqual([
      0,
      Number.MIN_VALUE,
      0.5,
      largestSample,
    ])
  })

  it('throws on every draw past the end by default', () => {
    const source = createScriptedRandom([0.5])
    source.next()
    expect(() => source.next()).toThrow('Scripted random source exhausted after 1 sample')
    expect(() => source.next()).toThrow('Scripted random source exhausted after 1 sample')
  })

  it('fails the first draw from an empty script', () => {
    expect(() => createScriptedRandom([]).next()).toThrow(
      'Scripted random source exhausted after 0 samples',
    )
  })

  it('repeats the script from the start on request', () => {
    const source = createScriptedRandom([0.25, 0.75], { onExhausted: 'repeat' })
    expect([source.next(), source.next(), source.next(), source.next(), source.next()]).toEqual([
      0.25, 0.75, 0.25, 0.75, 0.25,
    ])
  })

  it('rejects repeating an empty script', () => {
    expect(() => createScriptedRandom([], { onExhausted: 'repeat' })).toThrow(RangeError)
  })

  it('rejects an unknown exhaustion behavior', () => {
    // @ts-expect-error unsupported exhaustion behavior
    expect(() => createScriptedRandom([0.5], { onExhausted: 'host' })).toThrow(RangeError)
  })

  it.each([1, -Number.MIN_VALUE, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects the sample %s outside [0, 1) before any draw',
    (sample) => {
      expect(() => createScriptedRandom([0.5, sample])).toThrow(RangeError)
    },
  )

  it('rejects samples that are not numbers', () => {
    // @ts-expect-error samples must be numbers
    expect(() => createScriptedRandom(['0.5'])).toThrow(TypeError)
    // @ts-expect-error samples must be an array
    expect(() => createScriptedRandom(0.5)).toThrow(TypeError)
    expect(() => createScriptedRandom(Array<number>(1))).toThrow(TypeError)
  })

  it('keeps concurrent sources and later script changes independent', () => {
    const script = [0.1, 0.2]
    const left = createScriptedRandom(script)
    const right = createScriptedRandom(script)
    expect(left.next()).toBe(0.1)
    script[1] = 0.9
    expect([right.next(), left.next(), right.next()]).toEqual([0.1, 0.2, 0.2])
  })

  it('never draws host randomness, even when exhausted', () => {
    const host = vi.spyOn(Math, 'random')
    const source = createScriptedRandom([0.5])
    source.next()
    expect(() => source.next()).toThrow(Error)
    expect(host).not.toHaveBeenCalled()
  })
})
