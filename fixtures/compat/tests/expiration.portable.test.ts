import { Queue, type QueueEvent } from '@resiliencejs/admission'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { RideDispatcher } from './expiration-example.ts'

it('offers each ride while it is wanted and apologizes for the others', async () => {
  const time = createVirtualClock()
  const missed: string[] = []
  const dispatcher = new RideDispatcher({
    maxRides: 2,
    apologize: ({ passenger }) => void missed.push(passenger),
    time,
  })
  const needed = time.monotonicNow().add(Duration.minutes(1))
  expect(await dispatcher.request({ passenger: 'Ada', needed })).toBe(true)
  expect(await dispatcher.request({ passenger: 'Grace' })).toBe(true)
  const refused = dispatcher.request({ passenger: 'Alan' })
  time.advanceBy(Duration.seconds(2))
  expect(await refused).toBe(false)
  // Nobody uses the dispatcher meanwhile.
  time.advanceBy(Duration.minutes(1))
  expect(missed).toEqual(['Ada'])
  expect(await dispatcher.next()).toEqual({ passenger: 'Grace' })
  const idle = dispatcher.next()
  time.advanceBy(Duration.minutes(1))
  expect(await idle).toBe(undefined)
  expect(time.pendingTimerCount).toBe(0)
})

it('tells a maxWait from an inherited deadline', async () => {
  const time = createVirtualClock()
  const dispatcher = new RideDispatcher({ maxRides: 1, apologize: () => {}, time })
  const scope = createCancellationScope({
    deadline: Deadline.after(Duration.seconds(30), time),
    time,
  })
  const call = dispatcher.next({ scope })
  time.advanceBy(Duration.seconds(30))
  await expect(call).rejects.toThrow(DeadlineExceededError)
})

it('removes expired values by the time of the host', async () => {
  const { promise, resolve } = Promise.withResolvers<QueueEvent>()
  const queue = new Queue<string>({
    onEvent: (event) => {
      if (event.type === 'item.expired') resolve(event)
    },
  })
  queue.tryEnqueue('a', { item: { lifetime: '5ms' } })
  expect(await promise).toMatchObject({ type: 'item.expired', buffered: 0 })
})
