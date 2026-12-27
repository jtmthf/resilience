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

// Everything this package freezes is already a valid copy.
const resolved = new WeakSet<OperationSemantics>()

/** The last one found there. Operations usually share a few declarations, and this is cheaper. */
let latest: OperationSemantics | undefined

function remember<Semantics extends OperationSemantics>(semantics: Semantics): Semantics {
  Object.freeze(semantics)
  resolved.add(semantics)
  return semantics
}

const NON_IDEMPOTENT = remember({ kind: 'non-idempotent' as const })

export function readOnly(
  options: OverlapOptions = {},
): Extract<OperationSemantics, { kind: 'read-only' }> {
  return remember({
    kind: 'read-only',
    concurrencySafe: validateOverlap(options.concurrencySafe),
  })
}

export function idempotent(
  options: OverlapOptions = {},
): Extract<OperationSemantics, { kind: 'idempotent' }> {
  return remember({
    kind: 'idempotent',
    concurrencySafe: validateOverlap(options.concurrencySafe),
  })
}

export function keyedIdempotent(
  key: string,
  options: OverlapOptions = {},
): Extract<OperationSemantics, { kind: 'keyed-idempotent' }> {
  return remember({
    kind: 'keyed-idempotent',
    key: validateKey(key),
    concurrencySafe: validateOverlap(options.concurrencySafe),
  })
}

export function nonIdempotent(): Extract<OperationSemantics, { kind: 'non-idempotent' }> {
  return NON_IDEMPOTENT
}

function validateKey(key: unknown): string {
  if (typeof key !== 'string' || key === '') {
    throw new TypeError('Keyed-idempotent semantics require a nonempty string key')
  }
  return key
}

function validateOverlap(concurrencySafe: unknown): boolean | undefined {
  if (concurrencySafe !== undefined && typeof concurrencySafe !== 'boolean') {
    throw new TypeError('Expected concurrencySafe to be a boolean')
  }
  return concurrencySafe
}

/** Copies a valid declaration so that later mutation cannot weaken its safeguards. */
export function resolveSemantics(declared: OperationSemantics): OperationSemantics {
  if (declared === latest || resolved.has(declared)) {
    latest = declared
    return declared
  }
  const semantics: Readonly<Record<string, unknown>> = { ...declared }
  const { kind, key, concurrencySafe: overlap } = semantics
  const concurrencySafe = validateOverlap(overlap)
  if (kind === 'keyed-idempotent') {
    return remember({ kind, key: validateKey(key), concurrencySafe })
  }
  if (key !== undefined) {
    throw new TypeError('Only keyed-idempotent semantics accept an idempotency key')
  }
  if (kind === 'read-only' || kind === 'idempotent') {
    return remember({ kind, concurrencySafe })
  }
  if (kind !== 'non-idempotent') throw new TypeError('Expected known operation semantics')
  if (concurrencySafe === true) {
    throw new TypeError('Non-idempotent semantics cannot be concurrency safe')
  }
  return nonIdempotent()
}

/**
 * Semantics that let a settled attempt with the same key deny another must never
 * allow overlap. `AttemptHistory` relies on it to identify the outcome behind a denial.
 */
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
