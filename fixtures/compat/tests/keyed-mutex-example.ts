import { KeyedMutex, type WaitOptions } from '@resiliencejs/sync'

export interface AccountStore {
  readonly load: (id: string) => Promise<number>
  /** Saves every balance in one step, or none of them. */
  readonly save: (balances: ReadonlyMap<string, number>) => Promise<void>
}

export interface Deposit {
  readonly to: string
  readonly amount: number
}

export interface Transfer extends Deposit {
  readonly from: string
}

/** Accounts that each apply one update at a time without holding up the others. */
export class Accounts {
  readonly #store: AccountStore
  readonly #updates = new KeyedMutex<string>()

  constructor(store: AccountStore) {
    this.#store = store
  }

  /** Accounts with an update in progress or waiting. */
  get activeAccounts(): number {
    return this.#updates.size
  }

  /** Interrupting it skips the update unless it has already started. */
  deposit({ to, amount }: Deposit, options?: WaitOptions): Promise<void> {
    return this.#updates.runExclusive(
      to,
      async () => {
        const balance = await this.#store.load(to)
        await this.#store.save(new Map([[to, balance + amount]]))
      },
      options,
    )
  }

  /** Rejects without changing either balance if the first is too low. */
  async transfer(transfer: Transfer, options?: WaitOptions): Promise<void> {
    const { from, to } = transfer
    if (from === to) throw new RangeError('A transfer needs two accounts')
    // Opposite transfers would wait for each other if each took its own account first.
    const [first, second] = from < to ? [from, to] : [to, from]
    await this.#updates.runExclusive(
      first,
      () => this.#updates.runExclusive(second, () => this.#move(transfer), options),
      options,
    )
  }

  /** Expects both accounts to be held. */
  async #move({ from, to, amount }: Transfer): Promise<void> {
    const [source, target] = await Promise.all([this.#store.load(from), this.#store.load(to)])
    if (source < amount) throw new RangeError('Insufficient funds')
    await this.#store.save(
      new Map([
        [from, source - amount],
        [to, target + amount],
      ]),
    )
  }
}
