import { expect, it, vi } from 'vitest'
import * as local from '../src/index.js'

it('recognizes errors in both directions between two loaded copies', async () => {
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
    const timeout = new from.RepetitionTimeoutError({ lastOutcome: from.success('pending') })
    expect(timeout).not.toBeInstanceOf(to.RepetitionTimeoutError)
    expect(to.RepetitionTimeoutError.is(timeout)).toBe(true)
  }
})
