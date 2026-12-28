// The example in packages/sync/README.md, run on every supported host.
import { AsyncSignal, type WaitOptions } from '@resiliencejs/sync'

/** Holds requests while a connection is down and lets them all through once it is up. */
export class Connection {
  readonly #online = new AsyncSignal()

  connected(): void {
    this.#online.set()
  }

  disconnected(): void {
    this.#online.reset()
  }

  /** Rejects requests that are still waiting, and any made later. */
  close(): void {
    this.#online.close()
  }

  async request<Result>(send: () => Promise<Result>, options?: WaitOptions): Promise<Result> {
    await this.#online.wait(options)
    return send()
  }
}
