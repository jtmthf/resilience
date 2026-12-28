import { expect, it } from '@fixture/test-runner'
import { ClosedError } from '@resiliencejs/sync'
import { Progress } from './condition-example.ts'

it('reports completed work independently to subscribers with different targets', async () => {
  const progress = new Progress()
  const controller = new AbortController()
  const cancelled = progress
    .waitFor(1, { signal: controller.signal })
    .catch((error: unknown) => error)
  const later = progress.waitFor(2).catch((error: unknown) => error)
  const first: Promise<void> = progress.waitFor(1)
  controller.abort('left')
  progress.finishOne()
  await first
  await progress.waitFor(1)
  progress.close()
  expect(await cancelled).toBe('left')
  expect(await later).toBeInstanceOf(ClosedError)
})
