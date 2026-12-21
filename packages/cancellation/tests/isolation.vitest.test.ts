import { afterEach, it, expect, vi } from 'vitest'
import { withCancellationScope } from '../src/index.js'

afterEach(() => vi.restoreAllMocks())

it('runs a scope without host time or timers', async () => {
  const timer = vi.spyOn(globalThis, 'setTimeout')
  const wall = vi.spyOn(Date, 'now')
  const monotonic = vi.spyOn(performance, 'now')
  await withCancellationScope(() => Promise.resolve())
  expect(timer).not.toHaveBeenCalled()
  expect(wall).not.toHaveBeenCalled()
  expect(monotonic).not.toHaveBeenCalled()
})
