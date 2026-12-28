import { CountdownLatch, type WaitOptions } from '@resiliencejs/sync'

export interface Component {
  readonly start: () => Promise<void>
}

/** Starts components together and holds requests until every one of them is ready. */
export class Startup {
  readonly #ready: CountdownLatch

  constructor(components: readonly Component[]) {
    this.#ready = new CountdownLatch(components.length)
    for (const component of components) {
      component.start().then(
        () => this.#ready.countDown(),
        // The last report will never come, so reject the callers instead of leaving them waiting.
        () => this.#ready.close(),
      )
    }
  }

  /** How many components have yet to start. */
  get remaining(): number {
    return this.#ready.remaining
  }

  /** Interrupting it stops this caller's wait. The components keep starting. */
  async request<Result>(send: () => Promise<Result>, options?: WaitOptions): Promise<Result> {
    await this.#ready.wait(options)
    return send()
  }
}
