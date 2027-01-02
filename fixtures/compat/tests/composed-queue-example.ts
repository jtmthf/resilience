import { Queue, type DiscardReason, type QueueOptions } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Upload {
  readonly tenant: string
  readonly name: string
  readonly megabytes: number
  /** Whether a person waits for it. The rest are backups, which their tenant can send again. */
  readonly interactive: boolean
}

export interface ScanBacklogOptions {
  readonly maxUploads: number
  readonly maxMegabytes: number
  /** Receives each upload that was accepted but will not be scanned. */
  readonly skip: (upload: Upload, reason: DiscardReason) => void | Promise<void>
  /** Asks all tenants to hold back, or to go on. */
  readonly onPressure: (isHigh: boolean) => void
  /** Tests can control the time. */
  readonly time?: QueueOptions<Upload>['time']
}

/** Holds uploads until they are scanned, and keeps tenants out of each other's way. */
export class ScanBacklog {
  readonly #uploads: Queue<Upload>

  constructor({ maxUploads, maxMegabytes, skip, onPressure, time }: ScanBacklogOptions) {
    this.#uploads = new Queue<Upload>({
      capacity: { count: maxUploads, weight: maxMegabytes },
      weight: ({ megabytes }) => megabytes,
      order: {
        fairBy: ({ tenant }) => tenant,
        // A turn is worth 100 megabytes.
        share: () => 100,
        // Among the uploads of one tenant, a backup catches up with new interactive ones in a minute.
        priority: ({ interactive }) => (interactive ? 1 : 0),
        ageByOneEvery: '1m',
      },
      // An interactive upload replaces as many backups of its own tenant as it takes, or waits.
      overflow({ incoming, buffered }) {
        const { tenant, interactive } = incoming.value
        if (!interactive) return { kind: 'wait' }
        let megabytes = buffered.reduce((total, { weight }) => total + weight, incoming.weight)
        let count = buffered.length + 1
        const entries = buffered.filter(({ value, weight }) => {
          if (count <= maxUploads && megabytes <= maxMegabytes) return false
          if (value.interactive || value.tenant !== tenant) return false
          count--
          megabytes -= weight
          return true
        })
        const fits = count <= maxUploads && megabytes <= maxMegabytes
        return fits && entries.length > 0 ? { kind: 'evict', entries } : { kind: 'wait' }
      },
      watermarks: {
        weight: { high: Math.ceil(maxMegabytes * 0.8), low: Math.floor(maxMegabytes * 0.4) },
      },
      onDiscard: skip,
      onEvent: ({ type }) => {
        if (type === 'intake.paused' || type === 'intake.resumed') {
          onPressure(type === 'intake.paused')
        }
      },
      time,
    })
  }

  /** Resolves once the backlog is responsible for the upload. If it rejects, the caller still is. */
  async submit(upload: Upload, options?: WaitOptions): Promise<void> {
    // Nobody needs the result of an interactive upload after five minutes.
    const item = upload.interactive ? { lifetime: '5m' } : undefined
    await this.#uploads.enqueue(upload, { ...options, item })
  }

  /** Scans uploads until the backlog is closed and empty. Interrupting it skips none of the others. */
  async work(scan: (upload: Upload) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const upload of this.#uploads.items(options)) await scan(upload)
  }

  /** Refuses new uploads, including those that wait for space. */
  close(): void {
    this.#uploads.close()
  }
}
