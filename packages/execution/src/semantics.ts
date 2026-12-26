/**
 * What a developer guarantees about repeating a logical operation.
 * `concurrencySafe` states whether attempts may also overlap. Only read-only
 * operations assume it.
 */
export type OperationSemantics =
  | { readonly kind: 'read-only'; readonly concurrencySafe?: boolean | undefined }
  | { readonly kind: 'idempotent'; readonly concurrencySafe?: boolean | undefined }
  | {
      readonly kind: 'keyed-idempotent'
      /**
       * Nonempty and owned by the application, which persists it, sends it with
       * every attempt and relies on the dependency to honor it.
       */
      readonly key: string
      readonly concurrencySafe?: boolean | undefined
    }
  | { readonly kind: 'non-idempotent' }

interface OverlapOptions {
  readonly concurrencySafe?: boolean | undefined
}

export function readOnly(
  options: OverlapOptions = {},
): Extract<OperationSemantics, { kind: 'read-only' }> {
  return Object.freeze({ kind: 'read-only', concurrencySafe: overlapOption(options) })
}

export function idempotent(
  options: OverlapOptions = {},
): Extract<OperationSemantics, { kind: 'idempotent' }> {
  return Object.freeze({ kind: 'idempotent', concurrencySafe: overlapOption(options) })
}

export function keyedIdempotent(
  key: string,
  options: OverlapOptions = {},
): Extract<OperationSemantics, { kind: 'keyed-idempotent' }> {
  if (typeof key !== 'string' || key === '') {
    throw new TypeError('Keyed-idempotent semantics require a nonempty string key')
  }
  return Object.freeze({ kind: 'keyed-idempotent', key, concurrencySafe: overlapOption(options) })
}

export function nonIdempotent(): Extract<OperationSemantics, { kind: 'non-idempotent' }> {
  return Object.freeze({ kind: 'non-idempotent' })
}

function overlapOption({ concurrencySafe }: OverlapOptions): boolean | undefined {
  if (concurrencySafe !== undefined && typeof concurrencySafe !== 'boolean') {
    throw new TypeError('Expected concurrencySafe to be a boolean')
  }
  return concurrencySafe
}

/** Copies a valid declaration so that later mutation cannot weaken its safeguards. */
export function resolveSemantics(declared: OperationSemantics): OperationSemantics {
  const semantics: Readonly<Record<string, unknown>> = { ...declared }
  const { kind, key, concurrencySafe } = semantics
  if (concurrencySafe !== undefined && typeof concurrencySafe !== 'boolean') {
    throw new TypeError('Expected concurrencySafe to be a boolean')
  }
  if (kind === 'keyed-idempotent') {
    if (typeof key !== 'string') {
      throw new TypeError('Keyed-idempotent semantics require a nonempty string key')
    }
    return keyedIdempotent(key, { concurrencySafe })
  }
  if (key !== undefined) {
    throw new TypeError('Only keyed-idempotent semantics accept an idempotency key')
  }
  if (kind === 'read-only') return readOnly({ concurrencySafe })
  if (kind === 'idempotent') return idempotent({ concurrencySafe })
  if (kind !== 'non-idempotent') throw new TypeError('Expected known operation semantics')
  if (concurrencySafe === true) {
    throw new TypeError('Non-idempotent semantics cannot be concurrency safe')
  }
  return nonIdempotent()
}

export function allowsOverlap(semantics: OperationSemantics): boolean {
  switch (semantics.kind) {
    case 'read-only':
      return semantics.concurrencySafe ?? true
    case 'idempotent':
    case 'keyed-idempotent':
      return semantics.concurrencySafe ?? false
    case 'non-idempotent':
      return false
  }
}
