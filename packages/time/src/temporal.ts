interface TemporalDurationConstructor {
  readonly prototype: object
  from(duration: { readonly seconds: number; readonly nanoseconds: number }): unknown
}

interface TemporalInstantConstructor {
  readonly prototype: object
  fromEpochNanoseconds(epochNanoseconds: bigint): unknown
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

export function isNativeTemporalDuration(value: unknown, temporal: TemporalRuntime): boolean {
  return hasNativeBrand(value, temporal.Duration, 'sign', 'number')
}

export function isNativeTemporalInstant(value: unknown, temporal: TemporalRuntime): boolean {
  return hasNativeBrand(value, temporal.Instant, 'epochNanoseconds', 'bigint')
}

function hasNativeBrand(
  value: unknown,
  constructor: { readonly prototype: object },
  property: 'sign' | 'epochNanoseconds',
  propertyType: 'number' | 'bigint',
): boolean {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  // Realm-independent brand check: native prototype getters verify Temporal internal slots.
  try {
    const descriptor = Object.getOwnPropertyDescriptor(constructor.prototype, property)
    const getter: unknown = descriptor === undefined ? undefined : Reflect.get(descriptor, 'get')
    return typeof getter === 'function' && typeof Reflect.apply(getter, value, []) === propertyType
  } catch {
    return false
  }
}
