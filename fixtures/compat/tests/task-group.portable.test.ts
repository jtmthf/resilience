import { expect, it } from '@fixture/test-runner'
import { preparePage } from './task-group-example.ts'
import { publish, runClaimed } from './task-group-failures-example.ts'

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

it('uploads to every mirror before reporting those that failed', async () => {
  const uploaded: string[] = []
  const mirror = (name: string, failure?: Error) => ({
    async upload(release: string): Promise<void> {
      await Promise.resolve()
      if (failure !== undefined) throw failure
      uploaded.push(`${release} to ${name}`)
    },
  })
  const failures = [new Error('disk full'), new Error('unreachable')]
  const mirrors = [mirror('a', failures[0]), mirror('b'), mirror('c', failures[1])]
  const error: unknown = await publish({ release: 'v2', mirrors }).catch(
    (reason: unknown) => reason,
  )
  if (!(error instanceof AggregateError)) throw new Error('Expected an AggregateError')
  expect(error.errors).toEqual(failures)
  expect(uploaded).toEqual(['v2 to b'])
})

it('stops renewing the claim before returning the result of the job', async () => {
  const events: string[] = []
  const result: string = await runClaimed({
    run: () => Promise.resolve('report'),
    async renew(signal) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve())
      })
      events.push('stopped')
      signal.throwIfAborted()
    },
  })
  events.push(result)
  expect(events).toEqual(['stopped', 'report'])
})
