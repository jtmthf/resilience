/// <reference types="node" />
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createCancellationScope } from '@resiliencejs/cancellation'
import { expect, it } from 'vitest'
import { Queue } from '../src/index.js'

setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

async function countRetained(references: readonly WeakRef<object>[]): Promise<number> {
  // A WeakRef keeps its target alive until the current job ends.
  await new Promise((resolve) => {
    setImmediate(resolve)
  })
  collectGarbage()
  return references.filter((reference) => reference.deref() !== undefined).length
}

it.each(['producer', 'consumer'])(
  'releases values once delivered, when the %s came first',
  async (first) => {
    const queue = new Queue<object>()
    const count = 500
    const references: WeakRef<object>[] = []
    const wait = () => void queue.dequeue()
    if (first === 'consumer') for (let index = 0; index < count; index++) wait()
    for (let index = 0; index < count; index++) {
      const value = { index }
      references.push(new WeakRef(value))
      queue.tryEnqueue(value)
    }
    if (first === 'producer') {
      expect(await countRetained(references)).toBe(count)
      for (let index = 0; index < count; index++) wait()
    }
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
    expect(queue.snapshot()).toEqual({ buffered: 0, waitingConsumers: 0 })
  },
)

it('releases served waits while their signal and scope live on', async () => {
  const queue = new Queue<number>()
  const { signal } = new AbortController()
  const scope = createCancellationScope()
  const references = Array.from({ length: 500 }, () => {
    return new WeakRef(queue.dequeue({ signal, scope }))
  })
  expect(await countRetained(references)).toBe(500)
  for (const index of references.keys()) queue.tryEnqueue(index)
  expect(await countRetained(references)).toBeLessThanOrEqual(2)
  // Keep the sources reachable until the count is taken.
  expect([signal.aborted, scope.signal.aborted]).toEqual([false, false])
})

it('releases interrupted waits while the queue and signal live on', async () => {
  const queue = new Queue<object>()
  const references: WeakRef<object>[] = []
  const controllers = Array.from({ length: 500 }, () => new AbortController())
  const wait = (signal: AbortSignal) => {
    const delivery = queue.dequeue({ signal })
    delivery.catch(() => {})
    references.push(new WeakRef(delivery))
  }
  for (const { signal } of controllers) wait(signal)
  expect(await countRetained(references)).toBe(500)
  for (const controller of controllers) controller.abort()
  expect(await countRetained(references)).toBeLessThanOrEqual(2)
  expect(controllers.every(({ signal }) => signal.aborted)).toBe(true)
  expect(queue.snapshot()).toEqual({ buffered: 0, waitingConsumers: 0 })
})
