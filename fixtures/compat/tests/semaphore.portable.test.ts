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
