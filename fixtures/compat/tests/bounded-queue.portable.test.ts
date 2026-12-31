import { WaiterLimitError } from '@resiliencejs/admission'
import { ClosedError } from '@resiliencejs/sync'
import { expect, it } from '@fixture/test-runner'
import { UploadBuffer } from './bounded-queue-example.ts'

const upload = (name: string, size: number) => ({ name, bytes: new Uint8Array(size) })

/** Records the names of stored uploads. */
function recorder() {
  const stored: string[] = []
  const save = ({ name }: { readonly name: string }) => {
    stored.push(name)
    return Promise.resolve()
  }
  return { stored, save }
}

it('holds uploads within limits on their number and size', () => {
  const buffer = new UploadBuffer({ maxUploads: 2, maxBytes: 10 })
  expect(buffer.offer(upload('large', 8))).toBe(true)
  expect(buffer.offer(upload('too much', 3))).toBe(false)
  expect(buffer.offer(upload('empty', 0))).toBe(true)
  expect(buffer.offer(upload('one more', 0))).toBe(false)
  expect(() => buffer.offer(upload('impossible', 11))).toThrow(RangeError)
})

it('makes senders wait their turn, up to a limit', async () => {
  const buffer = new UploadBuffer({ maxUploads: 5, maxBytes: 10 })
  const { stored, save } = recorder()
  await buffer.add(upload('first', 10))
  const controller = new AbortController()
  const interrupted = buffer.add(upload('interrupted', 9), { signal: controller.signal })
  const waiting = buffer.add(upload('second', 9))
  await expect(buffer.add(upload('excess', 1))).rejects.toBeInstanceOf(WaiterLimitError)
  controller.abort('stopped')
  const next = buffer.add(upload('third', 1))
  await expect(interrupted).rejects.toBe('stopped')
  const storing = buffer.store(save)
  await Promise.all([waiting, next])
  buffer.close()
  await storing
  expect(stored).toEqual(['first', 'second', 'third'])
})

it('stores what it accepted and leaves the rest with waiting senders when it closes', async () => {
  const buffer = new UploadBuffer({ maxUploads: 1, maxBytes: 10 })
  const { stored, save } = recorder()
  await buffer.add(upload('accepted', 1))
  const waiting = buffer.add(upload('waiting', 1))
  buffer.close()
  await expect(waiting).rejects.toBeInstanceOf(ClosedError)
  await buffer.store(save)
  expect(stored).toEqual(['accepted'])
})
