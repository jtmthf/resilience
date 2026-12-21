// Resolve native types against the consumer's libs without referencing the Temporal namespace.
export type TemporalValue<K extends 'Duration' | 'Instant'> = typeof globalThis extends {
  Temporal: Record<K, { prototype: infer T }>
}
  ? T
  : never

// Without Temporal declarations, an instance cannot satisfy the method's receiver.
export type TemporalReceiver<T, Native> = [Native] extends [never] ? never : T

export function requireTemporal(): typeof Temporal {
  if (typeof globalThis.Temporal === 'undefined') {
    throw new Error('Temporal is not available in this runtime')
  }
  return globalThis.Temporal
}
