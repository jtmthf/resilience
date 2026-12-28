import { Semaphore } from '@resiliencejs/sync'

export function createWriter(write: (text: string) => Promise<number>): {
  save(text: string): Promise<number>
  trySave(text: string): Promise<number | undefined>
} {
  const slot = new Semaphore(1)
  return {
    save: (text: string): Promise<number> => slot.run(() => write(text)),
    async trySave(text: string): Promise<number | undefined> {
      using permit = slot.tryAcquire()
      if (!permit) return undefined
      return await write(text)
    },
  }
}
