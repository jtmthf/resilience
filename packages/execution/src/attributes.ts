/** Each instance identifies one attribute. Names are descriptive only. */
export class AttributeKey<in out T> {
  declare protected readonly value: T
  readonly name: string

  constructor(name: string) {
    this.name = name
    Object.freeze(this)
  }
}

/** Immutable bindings. Values remain owned by the caller. */
export class Attributes {
  readonly #values: Map<object, unknown>

  constructor(source?: Attributes) {
    this.#values = new Map(source && source.#values)
    Object.freeze(this)
  }

  get<T>(key: AttributeKey<T>): T | undefined
  /** Reads a key selected for observation without exposing the backing map. */
  get(key: object): unknown
  get(key: object): unknown {
    // Only with() writes bindings, pairing each key with its own value type.
    return this.#values.get(key)
  }

  with<T>(key: AttributeKey<T>, value: T): Attributes {
    const result = new Attributes(this)
    result.#values.set(key, value)
    return result
  }
}
