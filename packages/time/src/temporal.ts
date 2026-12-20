interface TemporalDurationConstructor {
  readonly prototype: object
  from(duration: { readonly seconds: number; readonly nanoseconds: number }): unknown
  [Symbol.hasInstance](value: unknown): boolean
}

interface TemporalInstantConstructor {
  readonly prototype: object
  fromEpochNanoseconds(epochNanoseconds: bigint): unknown
  [Symbol.hasInstance](value: unknown): boolean
}

/** The runtime portion of the optional global Temporal capability used by conversions. */
export interface TemporalRuntime {
  readonly Duration: TemporalDurationConstructor
  readonly Instant: TemporalInstantConstructor
}

export function requireTemporal(): TemporalRuntime {
  const temporal = (globalThis as { readonly Temporal?: unknown }).Temporal
  if (temporal === undefined) {
    throw new Error('Temporal is not available in this runtime')
  }
  return temporal as TemporalRuntime
}
