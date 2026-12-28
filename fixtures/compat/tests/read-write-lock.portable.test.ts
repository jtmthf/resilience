import { expect, it } from '@fixture/test-runner'
import { PageCache } from './read-write-lock-example.ts'

/** A cache whose loads of saved pages wait for `loading`, if given. */
function open(initial: Record<string, string>, loading?: Promise<void>) {
  const pages = new Map(Object.entries(initial))
  const loads: string[] = []
  const rendered: string[] = []
  const cache = new PageCache(
    {
      async load(path) {
        loads.push(path)
        const page = pages.get(path)
        if (page !== undefined) await loading
        return page
      },
      save: (path, html) => {
        pages.set(path, html)
        return Promise.resolve()
      },
      clear: () => {
        pages.clear()
        return Promise.resolve()
      },
    },
    (path) => {
      rendered.push(path)
      return Promise.resolve(`rendered ${path}`)
    },
  )
  return { cache, loads, rendered }
}

it('reads saved pages together and refuses to clear them meanwhile', async () => {
  const loading = Promise.withResolvers<void>()
  const { cache, loads } = open({ '/a': 'A', '/b': 'B' }, loading.promise)
  const pages = Promise.all([cache.get('/a'), cache.get('/b')])
  // Both loads have started, although neither has finished.
  expect(loads).toEqual(['/a', '/b'])
  expect(await cache.tryClear()).toBe(false)
  loading.resolve()
  expect(await pages).toEqual(['A', 'B'])
  expect(await cache.tryClear()).toBe(true)
  // The block released the lock, so later reads proceed.
  expect(await cache.get('/a')).toBe('rendered /a')
})

it('renders a missing page once, because each writer looks again', async () => {
  const { cache, rendered } = open({})
  const pages = await Promise.all([cache.get('/a'), cache.get('/a'), cache.get('/a')])
  expect(pages).toEqual(['rendered /a', 'rendered /a', 'rendered /a'])
  expect(rendered).toEqual(['/a'])
})

it('skips a render that is interrupted while others are reading', async () => {
  const loading = Promise.withResolvers<void>()
  const { cache, loads, rendered } = open({ '/a': 'A' }, loading.promise)
  const reading = cache.get('/a')
  const controller = new AbortController()
  const missing = cache.get('/b', { signal: controller.signal })
  // Its read finds nothing, and then it waits behind the first reader to write.
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  expect(loads).toEqual(['/a', '/b'])
  controller.abort('stopped')
  await expect(missing).rejects.toBe('stopped')
  loading.resolve()
  expect(await reading).toBe('A')
  expect(rendered).toEqual([])
  expect(await cache.get('/b')).toBe('rendered /b')
})
