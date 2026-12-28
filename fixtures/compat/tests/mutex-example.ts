import { Mutex, type WaitOptions } from '@resiliencejs/sync'

export interface AccountStore {
  readonly load: () => Promise<number>
  readonly save: (balance: number) => Promise<void>
}

/** An account whose updates each read the balance that the one before them saved. */
export class Account {
  readonly #store: AccountStore
  readonly #updates = new Mutex()

  constructor(store: AccountStore) {
    this.#store = store
  }

  /** Interrupting it skips the update unless it has already started. */
  deposit(amount: number, options?: WaitOptions): Promise<number> {
    return this.#updates.runExclusive(() => this.#add(amount), options)
  }

  /** Rejects without changing the balance if it is too low. */
  withdraw(amount: number, options?: WaitOptions): Promise<number> {
    return this.#updates.runExclusive(() => this.#add(-amount), options)
  }

  /** Adds interest unless another update is in progress. */
  async tryAddInterest(rate: number): Promise<number | undefined> {
    using permit = this.#updates.tryAcquire()
    if (!permit) return undefined
    const balance = await this.#store.load()
    return await this.#add(Math.round(balance * rate))
  }

  async #add(amount: number): Promise<number> {
    const balance = (await this.#store.load()) + amount
    if (balance < 0) throw new RangeError('Insufficient funds')
    await this.#store.save(balance)
    return balance
  }
}
