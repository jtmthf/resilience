import { Condition, type WaitOptions } from '@resiliencejs/sync'

export class Progress {
  readonly #changed = new Condition()
  #completed = 0

  finishOne(): void {
    this.#completed++
    this.#changed.notifyAll()
  }

  waitFor(count: number, options?: WaitOptions): Promise<void> {
    return this.#changed.waitUntil(() => this.#completed >= count, options)
  }

  close(): void {
    this.#changed.close()
  }
}
