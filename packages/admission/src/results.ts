/** The queue owns the value from now on. */
export interface AcceptedItem {
  readonly kind: 'accepted'
}

/**
 * The queue was full, or the value had expired. The queue passed it to `onDiscard`, which also
 * receives the reason. The caller no longer owns it.
 */
export interface DiscardedItem {
  readonly kind: 'discarded'
}

/** `full` means that the value was refused or would have to wait. The caller keeps it. */
export type EnqueueResult = AcceptedItem | DiscardedItem | { readonly kind: 'full' }

/**
 * A value that the caller now owns. The wrapper tells a queued `undefined` or
 * `null` from an empty queue, and keeps `await` from unwrapping a queued promise.
 */
export interface DequeuedItem<T> {
  readonly kind: 'item'
  readonly value: T
}

/** `closed` means that no value will ever follow, while `empty` can change. */
export type DequeueResult<T> =
  | DequeuedItem<T>
  | { readonly kind: 'empty' }
  | { readonly kind: 'closed' }

export const ACCEPTED: AcceptedItem = Object.freeze({ kind: 'accepted' })
export const DISCARDED: DiscardedItem = Object.freeze({ kind: 'discarded' })
export const FULL: EnqueueResult = Object.freeze({ kind: 'full' })
export const EMPTY: DequeueResult<never> = Object.freeze({ kind: 'empty' })
export const CLOSED: DequeueResult<never> = Object.freeze({ kind: 'closed' })
