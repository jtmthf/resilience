import { expect, it } from '@fixture/test-runner'
import { createWriter } from './semaphore-example.ts'

it('skips a busy writer and accepts another save after completion', async () => {
  const pending = Promise.withResolvers<number>()
  const writer = createWriter((text) =>
    text === 'first' ? pending.promise : Promise.resolve(text.length),
  )
  const saved = writer.save('first')
  expect(await writer.trySave('busy')).toBeUndefined()
  pending.resolve(5)
  expect(await saved).toBe(5)
  expect(await writer.trySave('next')).toBe(4)
  expect(await writer.trySave('again')).toBe(5)
})

it('saves in arrival order and skips a save that is interrupted before its turn', async () => {
  const pending = Promise.withResolvers<number>()
  const written: string[] = []
  const writer = createWriter((text) => {
    written.push(text)
    return text === 'first' ? pending.promise : Promise.resolve(text.length)
  })
  const controller = new AbortController()
  const { signal } = controller
  const first = writer.save('first', { signal })
  const skipped = writer.save('skipped', { signal }).catch((reason: unknown) => reason)
  const last = writer.save('last')
  controller.abort('stopped')
  expect(await skipped).toBe('stopped')
  // The first write has started, so it keeps the slot until it finishes.
  expect(written).toEqual(['first'])
  pending.resolve(5)
  expect(await first).toBe(5)
  expect(await last).toBe(4)
  expect(written).toEqual(['first', 'last'])
})
