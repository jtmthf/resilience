interface Subscription<Handler> {
  readonly source: AbortSignal
  readonly handlers: Set<Handler>
  readonly notify: () => void
}

/**
 * Each subscriber owns a registry. Callers check for an already aborted
 * signal before subscribing and detach when their work finishes.
 *
 * A direct listener can miss an abort when another listener stops propagation.
 * AbortSignal.any cannot unsubscribe, so retain one composed signal per input
 * even after its last handler detaches (ADR 0007).
 */
export function createSubscriber<Handler>(
  dispatch: (handlers: Iterable<Handler>) => void,
): (signal: AbortSignal, handler: Handler) => () => void {
  const subscriptions = new WeakMap<AbortSignal, Subscription<Handler>>()

  return (signal, handler) => {
    let subscription = subscriptions.get(signal)
    if (subscription === undefined) {
      const handlers = new Set<Handler>()
      subscription = {
        source: AbortSignal.any([signal]),
        handlers,
        notify(): void {
          dispatch(handlers)
        },
      }
      subscriptions.set(signal, subscription)
    }
    const { source, handlers, notify } = subscription
    if (handlers.size === 0) source.addEventListener('abort', notify, { once: true })
    handlers.add(handler)
    return () => {
      if (handlers.delete(handler) && handlers.size === 0) {
        source.removeEventListener('abort', notify)
      }
    }
  }
}
