import type { RuntimePolicy } from './layer.js'
import {
  allowsOverlap,
  nonIdempotent,
  resolveSemantics,
  type OperationSemantics,
} from './semantics.js'
import type { Work } from './work.js'

/** Reusable work and its repetition guarantees. Each execution has its own identity. */
export interface Operation<T> {
  readonly work: Work<T>
  readonly semantics: OperationSemantics
}

export function operation<T>(work: Work<T>, semantics: OperationSemantics): Operation<T> {
  if (typeof work !== 'function') throw new TypeError('Expected operation work to be a function')
  return new DeclaredOperation(work, resolveSemantics(semantics))
}

/** Recognizes operations made by `operation`, which are already valid and cannot change. */
class DeclaredOperation<T> implements Operation<T> {
  readonly #isDeclared = true
  readonly work: Work<T>
  readonly semantics: OperationSemantics

  constructor(work: Work<T>, semantics: OperationSemantics) {
    this.work = work
    this.semantics = semantics
    Object.freeze(this)
  }

  static is(value: object): boolean {
    return #isDeclared in value && value.#isDeclared
  }
}

export function resolveOperation<T>(
  input: Work<T> | Operation<T>,
  {
    override,
    demanding,
  }: {
    readonly override: OperationSemantics | undefined
    /** A policy that requires explicit semantics, if there is one. */
    readonly demanding: Pick<RuntimePolicy, 'name'> | undefined
  },
): Operation<T> {
  if (typeof input === 'function' && override === undefined && demanding) {
    throw new TypeError(
      `Policy "${demanding.name}" requires explicit semantics. Use operation(work, semantics) or pass { semantics } in execution options.`,
    )
  }
  if (typeof input === 'function')
    return {
      work: input,
      semantics: override === undefined ? nonIdempotent() : resolveSemantics(override),
    }

  const declaration = DeclaredOperation.is(input) ? input : operation(input.work, input.semantics)
  if (override !== undefined) {
    const supplied = resolveSemantics(override)
    const { semantics } = declaration
    if (
      supplied.kind !== semantics.kind ||
      allowsOverlap(supplied) !== allowsOverlap(semantics) ||
      (supplied.kind === 'keyed-idempotent' &&
        semantics.kind === 'keyed-idempotent' &&
        supplied.key !== semantics.key)
    ) {
      throw new TypeError('Execution semantics conflict with the declared operation semantics')
    }
  }
  return declaration
}
