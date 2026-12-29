import { Singleflight, type WaitOptions } from '@resiliencejs/sync'

export interface User {
  readonly id: string
  readonly name: string
}

/** Sends one request, which stops if the signal aborts. */
export type FetchUser = (id: string, signal: AbortSignal) => Promise<User>

/** Looks users up with at most one outstanding request for each. */
export class UserDirectory {
  readonly #fetchUser: FetchUser
  readonly #lookups = new Singleflight<string, User>()

  constructor(fetchUser: FetchUser) {
    this.#fetchUser = fetchUser
  }

  /** Callers share the user they receive, so they must not change it. Interrupting a call ends only that call. */
  find(id: string, options?: WaitOptions): Promise<User> {
    return this.#lookups.run(id, ({ signal }) => this.#fetchUser(id, signal), options)
  }

  /** Stops lookups, cancels outstanding requests and waits for them to finish. */
  close(): Promise<void> {
    return this.#lookups.close()
  }
}
