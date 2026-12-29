import { expect, it } from '@fixture/test-runner'
import { preparePage } from './task-group-example.ts'

it('prepares assets alongside the title before returning it', async () => {
  const assets = Promise.withResolvers<void>()
  const events: string[] = []
  const page: Promise<string> = preparePage({
    title() {
      events.push('title')
      return Promise.resolve('Inbox')
    },
    async loadAssets(signal) {
      signal.throwIfAborted()
      await assets.promise
      events.push('assets')
    },
  })
  expect(events).toEqual(['title'])
  assets.resolve()
  expect(await page).toBe('Inbox')
  expect(events).toEqual(['title', 'assets'])
})
