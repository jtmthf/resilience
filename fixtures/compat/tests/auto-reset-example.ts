// The example in packages/sync/README.md, run on every supported host.
import { AsyncSignal, type WaitOptions } from '@resiliencejs/sync'

/** Collects records for workers that each take everything added so far. */
export class Outbox {
  #records: string[] = []
  readonly #added = new AsyncSignal({ autoReset: true })

  add(record: string): void {
    this.#records.push(record)
    this.#added.set()
  }

  /** Lets workers take the records that are left, then rejects them. */
  close(): void {
    this.#added.close()
  }

  async takeBatch(options?: WaitOptions): Promise<readonly string[]> {
    // Another worker can empty the outbox before this one resumes, so check again.
    while (this.#records.length === 0) await this.#added.wait(options)
    const batch = this.#records
    this.#records = []
    return batch
  }
}
