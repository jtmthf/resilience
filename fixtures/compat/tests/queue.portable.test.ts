import { ClosedError } from '@resiliencejs/sync'
import { expect, it } from '@fixture/test-runner'
import { Outbox } from './queue-example.ts'

const mail = (text: string) => ({ to: 'ada@example.com', text })

/** An outbox whose workers record what they send, and what it saves. */
function recordedOutbox() {
  const saved: string[] = []
  const sent: string[] = []
  const outbox = new Outbox(({ text }) => {
    saved.push(text)
  })
  const work = (name: string, signal?: AbortSignal) =>
    outbox.work(
      ({ text }) => {
        sent.push(`${name} ${text}`)
        return Promise.resolve()
      },
      { signal },
    )
  return { outbox, saved, sent, work }
}

it('shares mail between workers until the outbox is closed and empty', async () => {
  const { outbox, saved, sent, work } = recordedOutbox()
  await outbox.submit(mail('early'))
  const workers = ['a', 'b'].map((name) => work(name))
  await outbox.submit(mail('late'))
  await outbox.submit(mail('last'))
  outbox.close()
  await expect(outbox.submit(mail('refused'))).rejects.toBeInstanceOf(ClosedError)
  await Promise.all(workers)
  expect(sent.map((entry) => entry.slice(2))).toEqual(['early', 'late', 'last'])
  expect(outbox.unsent).toBe(0)
  outbox.abandon()
  expect(saved).toEqual([])
})

it('leaves mail to the other workers when one is interrupted', async () => {
  const { outbox, sent, work } = recordedOutbox()
  const controller = new AbortController()
  const { signal } = controller
  const interrupted = work('a', signal)
  const other = work('b')
  controller.abort('stopped')
  await expect(outbox.submit(mail('refused'), { signal })).rejects.toBe('stopped')
  await outbox.submit(mail('left'))
  outbox.close()
  await expect(interrupted).rejects.toBe('stopped')
  await other
  expect(sent).toEqual(['b left'])
})

it('saves the mail that no worker had taken when it is abandoned', async () => {
  const { outbox, saved, sent, work } = recordedOutbox()
  const worker = work('a')
  const submissions = ['taken', 'left', 'behind'].map((text) => outbox.submit(mail(text)))
  outbox.abandon()
  await Promise.all(submissions)
  await expect(worker).rejects.toBeInstanceOf(ClosedError)
  expect(sent).toEqual(['a taken'])
  expect(saved).toEqual(['left', 'behind'])
})
