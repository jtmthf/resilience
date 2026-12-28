import { Semaphore, type WaitOptions } from '@resiliencejs/sync'

export interface Writer {
  /** Waits for its turn. Interrupting it skips the write unless it has already started. */
  save(text: string, options?: WaitOptions): Promise<number>
  /** Skips the write if another is in progress. */
  trySave(text: string): Promise<number | undefined>
}

export function createWriter(write: (text: string) => Promise<number>): Writer {
  const slot = new Semaphore(1)
  return {
    save: (text, options) => slot.run(() => write(text), options),
    async trySave(text) {
      using permit = slot.tryAcquire()
      if (!permit) return undefined
      return await write(text)
    },
  }
}
