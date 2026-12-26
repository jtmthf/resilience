/** Each instance identifies one stored value. Names are descriptive only. */
export class StorageKey<out T> {
  readonly name: string
  readonly initialize: () => T

  /** Calls `initialize` the first time each logical operation reads the key. */
  constructor(name: string, initialize: () => T) {
    this.name = name
    this.initialize = initialize
    Object.freeze(this)
  }
}

/**
 * State that the policies of one logical operation keep between invocations.
 * Unlike attributes, stored values are meant to be mutated and every position
 * in the pipeline sees the same ones.
 */
export class OperationStorage {
  readonly #values = new Map<object, unknown>()

  constructor() {
    Object.freeze(this)
  }

  /** Returns the operation's value for the key, creating it on first use. */
  get<T>(key: StorageKey<T>): T
  get(key: StorageKey<unknown>): unknown {
    // Only this method writes values, pairing each key with its own initializer's result.
    if (!this.#values.has(key)) this.#values.set(key, key.initialize())
    return this.#values.get(key)
  }
}
