import { expect, it } from '@fixture/test-runner'
import { Outbox } from './queue-example.ts'

const mail = (text: string) => ({ to: 'ada@example.com', text })

it('shares mail between workers, oldest first, whoever comes first', async () => {
  const outbox = new Outbox()
  const { signal, stop } = stoppable()
  const sent: string[] = []
  await outbox.submit(mail('early'))
  const workers = ['a', 'b'].map((name) =>
    outbox.work(
      ({ text }) => {
        sent.push(`${name} ${text}`)
        return Promise.resolve()
      },
      { signal },
    ),
  )
  await outbox.submit(mail('late'))
  expect(outbox.unsent).toBe(0)
  stop()
  for (const worker of workers) await expect(worker).rejects.toBe('stopped')
  expect(sent).toEqual(['a early', 'b late'])
})

it('sends mail that a worker had taken and keeps the rest when it stops', async () => {
  const outbox = new Outbox()
  const { signal, stop } = stoppable()
  const sent: string[] = []
  const worker = outbox.work(
    ({ text }) => {
      sent.push(text)
      return Promise.resolve()
    },
    { signal },
  )
  const submissions = [outbox.submit(mail('taken')), outbox.submit(mail('left'))]
  stop()
  await Promise.all(submissions)
  await expect(worker).rejects.toBe('stopped')
  await expect(outbox.submit(mail('refused'), { signal })).rejects.toBe('stopped')
  expect(sent).toEqual(['taken'])
  expect(outbox.unsent).toBe(1)
  expect(outbox.takeUnsent()).toEqual([mail('left')])
  expect(outbox.takeUnsent()).toEqual([])
})

function stoppable() {
  const controller = new AbortController()
  return { signal: controller.signal, stop: () => controller.abort('stopped') }
}
