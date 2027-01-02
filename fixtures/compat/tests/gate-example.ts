import { Gate, type AdmissionOptions } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface ImageRequest {
  readonly megapixels: number
  readonly resize: () => Promise<Uint8Array>
}

export interface ResizeResponse {
  readonly status: 200 | 413 | 503
  readonly image?: Uint8Array
}

export interface ResizerOptions {
  /** How many megapixels fit in memory at once. */
  readonly megapixels: number
  /** How many requests can wait for their turn. */
  readonly maxWaiting: number
}

/** Resizes images for an HTTP server without running out of memory, however many requests arrive. */
export class ImageResizer {
  readonly #memory: Gate

  constructor({ megapixels, maxWaiting }: ResizerOptions) {
    this.#memory = new Gate({ concurrency: megapixels, maxWaiting: { count: maxWaiting } })
  }

  /** Rejects if the client disconnects while it waits, or if `resize` fails. */
  async handle(
    { megapixels, resize }: ImageRequest,
    options?: WaitOptions,
  ): Promise<ResizeResponse> {
    const request: AdmissionOptions = { ...options, weight: megapixels, maxWait: '2s' }
    const result = await this.#memory.acquire(request)
    if (result.kind === 'rejected') {
      // An image that can never fit is the client's problem. Everything else can work later.
      return { status: result.reason.kind === 'weight-exceeded' ? 413 : 503 }
    }
    try {
      return { status: 200, image: await resize() }
    } finally {
      result.permit.release()
    }
  }

  /** Refuses waiting and new requests. Images that are being resized finish. */
  close(): void {
    this.#memory.close()
  }
}
