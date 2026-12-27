import type { RuntimePolicy } from './policy-invocation.js'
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
  return Object.freeze({ work, semantics: resolveSemantics(semantics) })
}

export function resolveOperation<T>(
  input: Work<T> | Operation<T>,
  {
    override,
    policies,
  }: { override: OperationSemantics | undefined; policies: readonly RuntimePolicy[] },
): Operation<T> {
  if (typeof input === 'function' && override === undefined) {
    const policy = policies.find((candidate) => candidate.requiresSemantics === true)
    if (policy)
      throw new TypeError(
        `Policy "${policy.name}" requires explicit semantics. Use operation(work, semantics) or pass { semantics } in execution options.`,
      )
  }
  if (typeof input === 'function')
    return {
      work: input,
      semantics: override === undefined ? nonIdempotent() : resolveSemantics(override),
    }

  const declaration = operation(input.work, input.semantics)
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
