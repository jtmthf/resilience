export type Outcome<T> =
  | { readonly kind: 'success'; readonly value: T }
  | { readonly kind: 'failure'; readonly error: unknown }
  | { readonly kind: 'rejected'; readonly error: unknown }
  | { readonly kind: 'cancelled'; readonly error: unknown }
  | { readonly kind: 'timeout'; readonly error: unknown }

export type OutcomeKind = Outcome<unknown>['kind']
