import { Deadline, DeadlineExceededError, Duration, Semaphore } from '@resiliencejs/core'
import { ResourcePool } from '@resiliencejs/sync'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { readPages, type HttpSession } from './http-example.ts'

it('queues a retry until the timed-out GET returns its slot and session', async () => {
  const time = createVirtualClock()
  const slots = new Semaphore(1)
  const first = Promise.withResolvers<string>()
  const calls: AbortSignal[] = []
  let opened = 0
  await using sessions = new ResourcePool<HttpSession>({
    max: 2,
    create() {
      opened++
      return {
        get(_url, signal) {
          calls.push(signal)
          return calls.length === 1 ? first.promise : Promise.resolve('fresh')
        },
      }
    },
  })
  const pages = readPages(['/news', '/news'], {
    slots,
    sessions,
    time,
    deadline: Deadline.after(Duration.seconds(5), time),
  })
  await time.advanceByAsync(Duration.milliseconds(1500))
  expect(calls.map((signal) => signal.aborted)).toEqual([true])
  expect(slots.pending).toBe(1)
  expect(sessions.leased).toBe(1)
  first.resolve('stale')
  await time.advanceByAsync(Duration.seconds(1))
  expect(await pages).toEqual(['fresh', 'fresh'])
  expect(calls.length).toBe(2)
  expect(opened).toBe(1)
  expect(slots.available).toBe(1)
})

it('expires both a running GET and a queued GET at the batch deadline', async () => {
  const time = createVirtualClock()
  const slots = new Semaphore(1)
  const calls: string[] = []
  await using sessions = new ResourcePool<HttpSession>({
    max: 2,
    create: () => ({
      async get(url, signal) {
        calls.push(url)
        await time.sleep(Duration.seconds(1), signal)
        return 'late'
      },
    }),
  })
  const result = readPages(['/news', '/weather'], {
    slots,
    sessions,
    time,
    deadline: Deadline.after(Duration.milliseconds(500), time),
  }).catch((error: unknown) => error)
  await time.advanceByAsync(Duration.milliseconds(250))
  expect(slots.pending).toBe(1)
  await time.advanceByAsync(Duration.milliseconds(250))
  expect(DeadlineExceededError.is(await result)).toBe(true)
  expect(calls).toEqual(['/news'])
  expect(slots.pending).toBe(0)
  expect(slots.available).toBe(1)
  expect(sessions.leased).toBe(0)
})
