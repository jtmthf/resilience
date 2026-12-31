import { Queue } from '@resiliencejs/admission'
import { createMonotonicTimeline } from '@resiliencejs/time'
import { expect, it } from '@fixture/test-runner'
import { RenderQueue } from './order-example.ts'

it('serves the earliest deadline first, and equal ones in arrival order', async () => {
  const timeline = createMonotonicTimeline()
  const queue = new RenderQueue()
  const request = (page: string, due: bigint) => queue.request({ page, due: timeline.instant(due) })
  request('archive', 900n)
  request('home', 100n)
  request('news', 500n)
  request('about', 100n)
  const foreign = createMonotonicTimeline().instant(1n)
  expect(() => queue.request({ page: 'lost', due: foreign })).toThrow(RangeError)

  const rendered: string[] = []
  const working = queue.work((page) => {
    // A more pressing page overtakes those that still wait.
    if (rendered.push(page) === 1) request('alert', 50n)
    return Promise.resolve()
  })
  while (rendered.length < 5) await Promise.resolve()
  queue.close()
  await working
  expect(rendered).toEqual(['home', 'alert', 'about', 'news', 'archive'])
})

it('serves the highest priority first, and zero by default', () => {
  const queue = new Queue<{ readonly name: string; readonly priority?: number }>({
    order: { priority: ({ priority }) => priority },
  })
  queue.tryEnqueue({ name: 'cleanup', priority: -1 })
  queue.tryEnqueue({ name: 'usual' })
  queue.tryEnqueue({ name: 'urgent', priority: 10 })
  const names = Array.from({ length: 3 }, () => {
    const taken = queue.tryDequeue()
    return taken.kind === 'item' ? taken.value.name : taken.kind
  })
  expect(names).toEqual(['urgent', 'usual', 'cleanup'])
})
