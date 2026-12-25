import { expect, it, vi } from 'vitest'
import * as local from '../src/index.js'

it('recognizes errors in both directions between two loaded copies', async () => {
  vi.resetModules()
  const other = await import('../src/index.js')
  expect(other.ResilienceError).not.toBe(local.ResilienceError)
  for (const [from, to] of [
    [local, other],
    [other, local],
  ] as const) {
    const error = new from.DeadlineExceededError()
    expect(error).not.toBeInstanceOf(to.ResilienceError)
    expect(to.DeadlineExceededError.is(error)).toBe(true)
    expect(to.ResilienceError.is(error)).toBe(true)
    expect(to.CancellationError.is(error)).toBe(false)
  }
})
