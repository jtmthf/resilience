import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { Outbox } from './auto-reset-example.ts'

function reasonOf(batch: Promise<readonly string[]>): Promise<unknown> {
  return batch.catch((reason: unknown) => reason)
}

it('gives each batch to one worker', async () => {
  const outbox = new Outbox()
  const first = outbox.takeBatch()
  const second = outbox.takeBatch()
  outbox.add('a')
  expect(await first).toEqual(['a'])
  outbox.add('b')
  outbox.add('c')
  expect(await second).toEqual(['b', 'c'])

  outbox.add('d')
  outbox.close()
  expect(await outbox.takeBatch()).toEqual(['d'])
  expect(await reasonOf(outbox.takeBatch())).toBeInstanceOf(ClosedError)
})

it('passes records on when a worker gives up, and keeps a batch it was already given', async () => {
  const outbox = new Outbox()
  const time = createVirtualClock()
  const scope = createCancellationScope({
    deadline: Deadline.after(Duration.seconds(1), time),
    time,
  })
  const impatient = outbox.takeBatch({ scope })
  const patient = outbox.takeBatch()
  time.advanceBy(Duration.seconds(1))
  outbox.add('a')
  expect(await reasonOf(impatient)).toBeInstanceOf(DeadlineExceededError)
  expect(await patient).toEqual(['a'])

  const controller = new AbortController()
  const given = outbox.takeBatch({ signal: controller.signal })
  outbox.add('b')
  controller.abort('too late')
  expect(await given).toEqual(['b'])
})
