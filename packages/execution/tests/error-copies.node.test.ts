import { expect, it, vi } from 'vitest'
import * as local from '../src/index.js'

it('recognizes rejections in both directions between two loaded copies', async () => {
  vi.resetModules()
  const other = await import('../src/index.js')
  expect(other.RejectionError).not.toBe(local.RejectionError)
  for (const [from, to] of [
    [local, other],
    [other, local],
  ] as const) {
    const error = new from.UnsafeRepetitionError('unsafe-overlap')
    expect(error).not.toBeInstanceOf(to.RejectionError)
    expect(to.UnsafeRepetitionError.is(error)).toBe(true)
    expect(to.RejectionError.is(error)).toBe(true)
    expect(to.ContinuationClosedError.is(error)).toBe(false)
  }
})
