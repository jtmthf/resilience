// Resolve native types only when the consumer includes their declarations, so
// the package still type-checks with ECMAScript declarations alone.

export type NativeSignal = typeof globalThis extends { AbortSignal: { prototype: infer Signal } }
  ? Signal
  : never
