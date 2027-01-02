import { expect, it } from '@fixture/test-runner'
import { ImageResizer } from './gate-example.ts'

const image = new Uint8Array(1)
const resized = { status: 200, image }

/** An image that takes until told to finish. */
function slowImage() {
  const { promise, resolve } = Promise.withResolvers<Uint8Array>()
  return { resize: () => promise, finish: () => resolve(image) }
}
const now = () => Promise.resolve(image)

it('resizes images together while they fit, and lets others wait their turn', async () => {
  const resizer = new ImageResizer({ megapixels: 10, maxWaiting: 2 })
  const slow = slowImage()
  const first = resizer.handle({ megapixels: 6, resize: slow.resize })
  expect(await resizer.handle({ megapixels: 4, resize: now })).toEqual(resized)
  const started: string[] = []
  const start = (name: string) => () => {
    started.push(name)
    return now()
  }
  const waiting = [
    resizer.handle({ megapixels: 8, resize: start('large') }),
    resizer.handle({ megapixels: 1, resize: start('small') }),
  ]
  expect(await resizer.handle({ megapixels: 1, resize: now })).toEqual({ status: 503 })
  expect(started).toEqual([])
  slow.finish()
  expect(await Promise.all([first, ...waiting])).toEqual([resized, resized, resized])
  expect(started).toEqual(['large', 'small'])
})

it('tells an image that can never fit from a busy server', async () => {
  const resizer = new ImageResizer({ megapixels: 10, maxWaiting: 0 })
  const slow = slowImage()
  const first = resizer.handle({ megapixels: 10, resize: slow.resize })
  expect(await resizer.handle({ megapixels: 11, resize: now })).toEqual({ status: 413 })
  expect(await resizer.handle({ megapixels: 1, resize: now })).toEqual({ status: 503 })
  slow.finish()
  expect(await first).toEqual(resized)
})

it('stops waiting for a client that leaves, and keeps the memory of a failed image available', async () => {
  const resizer = new ImageResizer({ megapixels: 10, maxWaiting: 2 })
  const slow = slowImage()
  const first = resizer.handle({ megapixels: 10, resize: slow.resize })
  const controller = new AbortController()
  const abandoned = resizer.handle({ megapixels: 10, resize: now }, { signal: controller.signal })
  controller.abort('disconnected')
  await expect(abandoned).rejects.toBe('disconnected')
  slow.finish()
  await first
  const broken = resizer.handle({
    megapixels: 10,
    resize: () => Promise.reject(new Error('broken image')),
  })
  await expect(broken).rejects.toThrow('broken image')
  expect(await resizer.handle({ megapixels: 10, resize: now })).toEqual(resized)
})

it('finishes the images that it has started when it closes', async () => {
  const resizer = new ImageResizer({ megapixels: 10, maxWaiting: 2 })
  const slow = slowImage()
  const first = resizer.handle({ megapixels: 10, resize: slow.resize })
  const waiting = resizer.handle({ megapixels: 1, resize: now })
  resizer.close()
  expect(await waiting).toEqual({ status: 503 })
  slow.finish()
  expect(await first).toEqual(resized)
})
