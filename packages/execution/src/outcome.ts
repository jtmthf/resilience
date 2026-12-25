export type Outcome<T> =
  | { readonly kind: 'success'; readonly value: T }
  | { readonly kind: 'failure'; readonly error: unknown }

export type OutcomeKind = Outcome<unknown>['kind']
