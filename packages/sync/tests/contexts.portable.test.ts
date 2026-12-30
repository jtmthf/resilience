import { describe, expect, it } from '@fixture/test-runner'
import { ResourcePool, Singleflight, TaskGroup, type TaskContext } from '../src/index.js'

interface Started {
  readonly context: Partial<TaskContext>
  /** Aborts the signal of the work. */
  readonly stop: () => void
}

const primitives: readonly (readonly [string, () => Started])[] = [
  [
    'a flight',
    () => {
      const flights = new Singleflight<string, void>()
      const caller = new AbortController()
      const { context, receive } = createReceiver()
      flights.run('key', receive, { signal: caller.signal }).catch(() => undefined)
      return { context: context(), stop: () => caller.abort() }
    },
  ],
  [
    'a task group',
    () => {
      const group = new TaskGroup()
      const { context, receive } = createReceiver()
      group.spawn(receive).catch(() => undefined)
      return { context: context(), stop: () => group.cancel() }
    },
  ],
  [
    'the creation of a resource',
    () => {
      const caller = new AbortController()
      const { context, receive } = createReceiver()
      const pool = new ResourcePool({ max: 1, create: receive })
      pool.acquire({ signal: caller.signal }).catch(() => undefined)
      return { context: context(), stop: () => caller.abort() }
    },
  ],
]

/** Work that hands over its context and never finishes. */
function createReceiver() {
  let received: Partial<TaskContext> | undefined
  return {
    context: () => received ?? expect.unreachable(),
    receive: (context: Partial<TaskContext>): Promise<void> => {
      received = context
      return Promise.withResolvers<void>().promise
    },
  }
}

for (const [name, begin] of primitives) {
  describe(`the context of ${name}`, () => {
    it('keeps its members when it is copied into other options', () => {
      const { context, stop } = begin()
      const options = { ...context, method: 'POST' }
      expect(options.signal).toBe(context.signal)
      expect(options.deadline).toBe(context.deadline)
      expect(options.signal?.aborted).toBe(false)
      stop()
      expect(options.signal?.aborted).toBe(true)
    })

    it('can be read through a proxy', () => {
      const { context } = begin()
      expect(new Proxy(context, {}).signal).toBe(context.signal)
    })
  })
}
