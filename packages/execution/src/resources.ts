// Keep declarations usable without the optional disposable library.
type Resource = SymbolConstructor extends {
  readonly dispose: infer Sync extends symbol
  readonly asyncDispose: infer Async extends symbol
}
  ? { [K in Sync]: () => void } | { [K in Async]: () => PromiseLike<void> }
  : never

export interface ExecutionResources {
  /** Register a disposable and return it. Async disposal takes precedence. */
  use<T extends Resource>(resource: T): T
  /** Run after attached work drains, in reverse registration order with use(). */
  defer(cleanup: () => void | PromiseLike<void>): void
  /**
   * Interrupt live work on cancellation. Normal completion skips these callbacks.
   * Cleanup waits for a returned promise, such as one for work that is still stopping.
   */
  onCancel(interrupt: (reason: unknown) => void | PromiseLike<void>): void
}
