import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { Connection } from './async-signal-example.ts'

const send = () => Promise.resolve('sent')

function reasonOf(request: Promise<string>): Promise<unknown> {
  return request.catch((reason: unknown) => reason)
}

it('holds requests until connected and again after a disconnection', async () => {
  const connection = new Connection()
  const waiting = [connection.request(send), connection.request(send)]
  connection.connected()
  expect(await Promise.all(waiting)).toEqual(['sent', 'sent'])
  expect(await connection.request(send)).toBe('sent')

  connection.disconnected()
  const { signal } = new AbortController()
  const held = connection.request(send, { signal })
  connection.close()
  expect(await reasonOf(held)).toBeInstanceOf(ClosedError)
  expect(await reasonOf(connection.request(send))).toBeInstanceOf(ClosedError)
})

it('gives up on a held request without sending it when a signal or deadline interrupts', async () => {
  const connection = new Connection()
  const controller = new AbortController()
  const time = createVirtualClock()
  const budget = Duration.seconds(1)
  using scope = createCancellationScope({ deadline: Deadline.after(budget, time), time })
  let sent = 0
  const count = () => {
    sent += 1
    return send()
  }
  const aborted = connection.request(count, { signal: controller.signal, scope })
  const expired = connection.request(count, { scope })
  controller.abort('left the page')
  time.advanceBy(budget)
  connection.connected()
  expect(await reasonOf(aborted)).toBe('left the page')
  expect(await reasonOf(expired)).toBeInstanceOf(DeadlineExceededError)
  expect(sent).toBe(0)
})
