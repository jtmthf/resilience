/** The queue owns the value from now on. */
export interface AcceptedItem {
  readonly kind: 'accepted'
}

/** `full` means that the value would have to wait. The caller keeps it. */
export type EnqueueResult = AcceptedItem | { readonly kind: 'full' }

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
