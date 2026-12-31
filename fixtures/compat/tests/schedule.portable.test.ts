import { Queue } from '@resiliencejs/admission'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { Reminders } from './schedule-example.ts'

it('delivers each reminder when it is due, whatever order they were added in', async () => {
  const time = createVirtualClock()
  const reminders = new Reminders(time)
  const delivered: string[] = []
  reminders.add({ text: 'stand up', delay: Duration.minutes(30) })
  const delivery = reminders.deliver((text) => {
    delivered.push(text)
    return Promise.resolve()
  })
  await time.advanceByAsync(Duration.minutes(10))
  // Due sooner than the one that the queue already waits for.
  reminders.add({ text: 'drink water', delay: Duration.minutes(5) })
  expect(delivered).toEqual([])
  await time.advanceByAsync(Duration.minutes(5))
  expect(delivered).toEqual(['drink water'])
  reminders.close()
  await time.advanceByAsync(Duration.minutes(15))
  await delivery
  expect(delivered).toEqual(['drink water', 'stand up'])
  expect(time.pendingTimerCount).toBe(0)
})

it('wakes up by the time of the host', async () => {
  const reminders = new Reminders()
  reminders.add({ text: 'soon', delay: Duration.milliseconds(5) })
  reminders.close()
  const delivered: string[] = []
  await reminders.deliver((text) => {
    delivered.push(text)
    return Promise.resolve()
  })
  expect(delivered).toEqual(['soon'])
})

it('keeps the values of a schedule that fails on a wake-up', async () => {
  const time = createVirtualClock()
  const failure = new Error('undecided')
  const events: string[] = []
  const queue = new Queue<string>({
    time,
    order: {
      schedule: ({ eligible: [entry], now }) => {
        if (entry?.enqueuedAt.equals(now) !== true) throw failure
        return { kind: 'wake', at: now.add(Duration.seconds(1)) }
      },
    },
    onDiscard: (value, reason) => events.push(`${value} ${reason}`),
    onEvent: (event) => {
      if (event.type === 'scheduler.failed') events.push(`${event.type} ${event.error === failure}`)
    },
  })
  queue.tryEnqueue('a')
  const delivery = queue.dequeue().catch((error: unknown) => error)
  time.advanceBy(Duration.seconds(1))
  expect(await delivery).toBe(failure)
  expect(queue.snapshot()).toMatchObject({ buffered: 1, failed: true })
  queue.dispose()
  expect(events).toEqual(['scheduler.failed true', 'a disposed'])
})
