import { describe, expect, it } from '@fixture/test-runner'
import { Queue } from '../src/index.js'
import { hasEnded } from './has-ended.js'

describe('whenReady', () => {
  it('fulfills at once while a value would be accepted', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 } })
    await queue.whenReady()
    await new Queue<string>().whenReady()
    expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingForReadiness: 0 })
  })

  it('waits for space that a consumer frees', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 } })
    queue.tryEnqueue('a')
    const ready = queue.whenReady()
    expect(await hasEnded(ready)).toBe(false)
    expect(queue.snapshot()).toMatchObject({ waitingForReadiness: 1, waitingProducers: 0 })
    queue.tryDequeue()
    expect(queue.snapshot()).toMatchObject({ waitingForReadiness: 0 })
    await ready
  })

  it('reserves nothing, so another producer can take the space first', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 } })
    queue.tryEnqueue('a')
    const told = queue.whenReady().then(() => queue.tryEnqueue('told'))
    queue.tryDequeue()
    // The caller was told, but has yet to resume.
    expect(queue.snapshot()).toMatchObject({ waitingForReadiness: 0, buffered: 0 })
    expect(queue.tryEnqueue('other')).toEqual({ kind: 'accepted' })
    expect(await told).toEqual({ kind: 'full' })
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'other' })
  })

  it('tells everyone whose value would fit, and waits with the others', async () => {
    const queue = new Queue<string>({
      capacity: { weight: 5 },
      waiters: { producers: 1 },
      weight: ({ length }) => length,
    })
    queue.tryEnqueue('abc')
    queue.tryEnqueue('de')
    const heavy = queue.whenReady({ weight: 4 })
    const light = [queue.whenReady({ weight: 3 }), queue.whenReady()]
    queue.tryDequeue()
    await Promise.all(light)
    expect(await hasEnded(heavy)).toBe(false)
    queue.tryDequeue()
    await heavy
  })

  it('waits behind producers that wait for space', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 } })
    queue.tryEnqueue('a')
    const controller = new AbortController()
    const producer = queue.enqueue('b')
    const ready = queue.whenReady()
    queue.tryDequeue()
    await producer
    expect(await hasEnded(ready)).toBe(false)
    const interrupted = queue.enqueue('c', { signal: controller.signal })
    interrupted.catch(() => {})
    queue.tryDequeue()
    expect(await hasEnded(ready)).toBe(false)
    queue.tryDequeue()
    await ready
  })

  it('tells of space that an interrupted producer no longer waits for', async () => {
    const queue = new Queue<string>({
      capacity: { weight: 3 },
      waiters: { producers: 1 },
      weight: ({ length }) => length,
    })
    queue.tryEnqueue('ab')
    const controller = new AbortController()
    queue.enqueue('cd', { signal: controller.signal }).catch(() => {})
    const ready = queue.whenReady()
    expect(await hasEnded(ready)).toBe(false)
    controller.abort()
    await ready
  })

  it('tells of a consumer if the queue has no buffer', async () => {
    const queue = new Queue<string>({ capacity: { count: 0 }, waiters: { producers: 0 } })
    const ready = queue.whenReady()
    expect(await hasEnded(ready)).toBe(false)
    const delivery = queue.dequeue()
    await ready
    expect(queue.tryEnqueue('a')).toEqual({ kind: 'accepted' })
    expect(await delivery).toEqual({ kind: 'item', value: 'a' })
  })

  it.each([0, 1.5, 6])('refuses a weight that could never fit: %d', async (weight) => {
    const queue = new Queue<string>({
      capacity: { weight: 5 },
      waiters: { producers: 0 },
      weight: () => 1,
    })
    await expect(queue.whenReady({ weight })).rejects.toThrow(RangeError)
  })

  it('refuses a weight for a queue that does not weigh its values', async () => {
    const queue = new Queue<string>({ capacity: { count: 2 } })
    await expect(queue.whenReady({ weight: 1 })).rejects.toThrow(TypeError)
  })
})
