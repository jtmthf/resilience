// Resolve native types only when the consumer includes their declarations, so
// the package still type-checks with ECMAScript declarations alone.

export type NativeSignal = typeof globalThis extends { AbortSignal: { prototype: infer Signal } }
  ? Signal
  : never

type DisposeSymbol = SymbolConstructor extends { readonly dispose: infer Dispose extends symbol }
  ? Dispose
  : never

/** The `Symbol.dispose` method that `using` calls. */
export type DisposalHook = { [Key in DisposeSymbol]: () => void }

type AsyncDisposeSymbol = SymbolConstructor extends {
  readonly asyncDispose: infer Dispose extends symbol
}
  ? Dispose
  : never

export type AsyncDisposalHook = { [Key in AsyncDisposeSymbol]: () => Promise<void> }
