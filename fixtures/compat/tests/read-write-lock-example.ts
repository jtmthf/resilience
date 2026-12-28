import { ReadWriteLock, type WaitOptions } from '@resiliencejs/sync'

export interface PageStore {
  readonly load: (path: string) => Promise<string | undefined>
  readonly save: (path: string, html: string) => Promise<void>
  readonly clear: () => Promise<void>
}

/** Rendered pages in a store that nobody may read while it changes. */
export class PageCache {
  readonly #store: PageStore
  readonly #render: (path: string) => Promise<string>
  readonly #lock = new ReadWriteLock()

  constructor(store: PageStore, render: (path: string) => Promise<string>) {
    this.#store = store
    this.#render = render
  }

  /** Reads a saved page alongside other readers, or renders and saves it alone. */
  async get(path: string, options?: WaitOptions): Promise<string> {
    const saved = await this.#lock.read(() => this.#store.load(path), options)
    if (saved !== undefined) return saved
    // The read has released the lock, so another caller can save the page first. Look again.
    return this.#lock.write(
      async () => (await this.#store.load(path)) ?? (await this.#add(path)),
      options,
    )
  }

  /** Removes every page unless the store is in use. */
  async tryClear(): Promise<boolean> {
    using permit = this.#lock.tryAcquireWrite()
    if (!permit) return false
    await this.#store.clear()
    return true
  }

  async #add(path: string): Promise<string> {
    const html = await this.#render(path)
    await this.#store.save(path, html)
    return html
  }
}
