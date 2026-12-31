import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Upload {
  readonly name: string
  readonly bytes: Uint8Array
}

export interface UploadLimits {
  readonly maxUploads: number
  readonly maxBytes: number
}

/** Holds uploads in memory until they are stored, within limits on their number and total size. */
export class UploadBuffer {
  readonly #uploads: Queue<Upload>

  constructor({ maxUploads, maxBytes }: UploadLimits) {
    this.#uploads = new Queue<Upload>({
      capacity: { count: maxUploads, weight: maxBytes },
      // A weight is at least 1, even for an empty file.
      weight: ({ bytes }) => Math.max(1, bytes.length),
      // Each waiting sender holds one more upload in memory.
      waiters: { producers: 2 },
    })
  }

  /** Waits for space, so that senders slow down to the pace of storage. Rejects if too many already wait. */
  async add(upload: Upload, options?: WaitOptions): Promise<void> {
    await this.#uploads.enqueue(upload, options)
  }

  /** Accepts the upload only if there is space now. */
  offer(upload: Upload): boolean {
    return this.#uploads.tryEnqueue(upload).kind === 'accepted'
  }

  /** Stores uploads until the buffer is closed and empty. */
  async store(save: (upload: Upload) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const upload of this.#uploads.items(options)) await save(upload)
  }

  /** Refuses new uploads, including those of waiting senders. */
  close(): void {
    this.#uploads.close()
  }
}
