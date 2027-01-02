import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

/** A connection that can keep sending for a moment after it was asked to pause. */
export interface Connection {
  pause(): void
  resume(): void
}

/** Holds log lines until they are written, and slows down whoever supplies them. */
export class LogBuffer {
  readonly #lines: Queue<string>

  constructor(connection: Connection) {
    this.#lines = new Queue<string>({
      capacity: { count: 1_000 },
      // The space above the high mark is for lines that were already on their way.
      watermarks: { count: { high: 800, low: 200 } },
      onEvent: ({ type }) => {
        if (type === 'intake.paused') connection.pause()
        if (type === 'intake.resumed') connection.resume()
      },
    })
  }

  /** Takes a line from the connection. Returns false if it did not pause in time and the line is lost. */
  receive(line: string): boolean {
    return this.#lines.tryEnqueue(line).kind === 'accepted'
  }

  /** Copies an archive, and reads each batch only once there is a need for it. */
  async copy(
    readBatch: () => Promise<readonly string[] | undefined>,
    options?: WaitOptions,
  ): Promise<void> {
    for (;;) {
      await this.#lines.whenReady(options)
      const batch = await readBatch()
      if (batch === undefined) return
      // The connection can have used the space meanwhile, so each line still waits for its own.
      for (const line of batch) await this.#lines.enqueue(line, options)
    }
  }

  /** Writes lines until the buffer is closed and empty. */
  async write(save: (line: string) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const line of this.#lines.items(options)) await save(line)
  }

  /** Refuses new lines and ends every copy. */
  close(): void {
    this.#lines.close()
  }
}
