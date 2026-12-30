import { expect, expectTypeOf, it } from 'vitest'
import type { WaitOptions } from '@resiliencejs/sync'
import {
  Queue,
  type DequeuedItem,
  type DequeueResult,
  type EnqueueResult,
  type QueueEvent,
  type QueueSnapshot,
} from '../src/index.js'

export function rejectedUsage(queue: Queue<string>, controller: AbortController): void {
  // @ts-expect-error a queue of strings does not accept a number
  queue.tryEnqueue(1)
  // @ts-expect-error an enqueue needs a value
  void queue.enqueue()
  // @ts-expect-error an immediate operation cannot be interrupted
  queue.tryDequeue({ signal: controller.signal })
  // @ts-expect-error a signal belongs under a named option
  void queue.dequeue(controller.signal)
  // @ts-expect-error pass the signal, not its controller
  void queue.enqueue('a', { signal: controller })
  // @ts-expect-error check for an item before reading its value
  expectTypeOf(queue.tryDequeue().value)
  // @ts-expect-error without a type argument, nothing says what the queue holds
  expectTypeOf<DequeueResult<string>>(new Queue().tryDequeue())
}

it('carries the value type from the type argument to every result', () => {
  const queue = new Queue<string | undefined>()
  const options: WaitOptions = {}
  expectTypeOf(queue.tryEnqueue('a')).toEqualTypeOf<EnqueueResult>()
  expectTypeOf(queue.enqueue('b', options)).toEqualTypeOf<Promise<EnqueueResult>>()
  expectTypeOf(queue.dequeue(options)).toEqualTypeOf<Promise<DequeuedItem<string | undefined>>>()
  expectTypeOf(queue.snapshot()).toEqualTypeOf<QueueSnapshot>()
  const taken = queue.tryDequeue()
  expectTypeOf(taken).toEqualTypeOf<DequeueResult<string | undefined>>()
  if (taken.kind !== 'item') throw new Error('Expected an item')
  expectTypeOf(taken.value).toEqualTypeOf<string | undefined>()
  expect(taken.value).toBe('b')
})

it('keeps a queued promise distinct from the promise that delivers it', async () => {
  const queue = new Queue<Promise<number>>()
  queue.tryEnqueue(Promise.resolve(1))
  const { value } = await queue.dequeue()
  expectTypeOf(value).toEqualTypeOf<Promise<number>>()
  expect(await value).toBe(1)
})

it('infers the event passed to an inline observer', () => {
  const queue = new Queue<string>({
    onEvent: (event) => expectTypeOf(event).toEqualTypeOf<QueueEvent>(),
  })
  expect(queue.tryEnqueue('a').kind).toBe('accepted')
})
