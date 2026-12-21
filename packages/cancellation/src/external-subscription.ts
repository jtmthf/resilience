/** Runs when a signal aborts, returning the step that notifies listeners. */
type AbortHandler = () => () => void

interface Subscription {
  readonly source: AbortSignal
  readonly handlers: Set<AbortHandler>
  readonly notify: () => void
}

const subscriptions = new WeakMap<AbortSignal, Subscription>()

/**
 * Calls `handler` if `signal`, which must still be active, aborts. Returns a
 * function that detaches it. Every handler runs before any returned step.
 *
 * any() cannot unsubscribe, so handlers share one composed signal per input.
 * Listening to the input directly could miss an abort whose propagation
 * another listener stops. `@resilience/time` keeps its own copy for sleeps.
 */
export function onExternalAbort(signal: AbortSignal, handler: AbortHandler): () => void {
  let subscription = subscriptions.get(signal)
  if (subscription === undefined) {
    const handlers = new Set<AbortHandler>()
    subscription = {
      source: AbortSignal.any([signal]),
      handlers,
      notify(): void {
        const steps: (() => void)[] = []
        for (const handle of handlers) steps.push(handle())
        for (const step of steps) step()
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
