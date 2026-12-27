import {
  compose,
  type Composable,
  type ComposedPipeline,
  type Continuation,
  type ExecutionContext,
  type ExplicitPipeline,
  type Outcome,
  type Pipeline,
  type Policy,
  type PolicyContext,
  type PolicyEvent,
  type TransformPipeline,
} from '@resilience/execution'
import { inspectCallback, isInterrupted } from './callback.js'
import { requireInstance } from './executable.js'

export interface ConditionalOptions {
  /** Distinguishes this policy from other conditional policies. */
  readonly instance?: string | undefined
}

/** Reports which branch the predicate selected, before that branch runs. */
export type ConditionalEvent = PolicyEvent<
  'policy.custom.conditional.selected',
  {
    /** `none` when the predicate was false and there was no alternative. */
    readonly branch: 'then' | 'else' | 'none'
  }
>

type WithoutRequirement<P> = P extends ExplicitPipeline<infer Inner> ? Inner : P

// Wrapping each input in a parameter intersects them when they are inferred together.
type InputCheck<P> =
  P extends Pipeline<unknown>
    ? never
    : P extends TransformPipeline<infer Input, infer _Output, infer _Values>
      ? (input: Input) => void
      : never

type InputOf<P> = [InputCheck<P>] extends [(input: infer Input) => void] ? Input : never

// A branch without a transform returns whatever the work did, which the transform's
// input bounds. The result of each execution is not known until then.
type OutputOf<P, Input> =
  P extends Pipeline<infer Added>
    ? Input | Added
    : P extends TransformPipeline<infer _Input, infer Output, infer _Values>
      ? Output
      : never

type ValuesOf<P, Input> =
  P extends Pipeline<infer Added>
    ? Input | Added
    : P extends TransformPipeline<infer _Input, infer _Output, infer Values>
      ? Values
      : never

type Either<P> = [P] extends [Pipeline<infer Added>]
  ? Pipeline<Added>
  : TransformPipeline<InputOf<P>, OutputOf<P, InputOf<P>>, ValuesOf<P, InputOf<P>>>

type Choice<P> =
  Extract<P, { readonly requiresSemantics: boolean }> extends never
    ? Either<P>
    : ExplicitPipeline<Either<WithoutRequirement<P>>>

/**
 * A pipeline that runs one of two branches. Its result can be that of either one, and
 * it requires explicit semantics if either does.
 */
export type Conditional<
  Then extends Composable,
  Else extends Composable | undefined = undefined,
> = Choice<
  | ComposedPipeline<readonly [Then]>
  | (Else extends Composable ? ComposedPipeline<readonly [Else]> : Pipeline)
>

/**
 * Runs one of two branches, each a policy or a pipeline, as if it were composed in this
 * position. The predicate is evaluated once each time the policy is entered, so a retry
 * outside it chooses again. If it is false and there is no alternative, the call passes
 * through unchanged.
 *
 * Observers of either branch receive the events of the whole operation, whichever branch
 * runs, just as they do when a pipeline is nested in another. An observer that both
 * branches share receives each event once.
 *
 * @throws {TypeError} if the predicate is not a function, a branch is neither a policy
 * nor a pipeline, or the instance is not a string.
 */
// oxlint-disable-next-line max-params -- The arguments read in order, as in `if (a) b else c`.
export function when<Then extends Composable, Else extends Composable | undefined = undefined>(
  predicate: (context: ExecutionContext) => boolean | PromiseLike<boolean>,
  thenBranch: Then,
  elseBranch?: Else,
  options?: ConditionalOptions,
): Conditional<Then, Else>
// oxlint-disable-next-line max-params -- Implements the signature above.
export function when(
  predicate: (context: ExecutionContext) => boolean | PromiseLike<boolean>,
  thenBranch: Policy<unknown> | Pipeline<unknown>,
  elseBranch?: Policy<unknown> | Pipeline<unknown>,
  { instance }: ConditionalOptions = {},
): unknown {
  // Conditional describes a pipeline of the one policy below, which returns what the
  // selected branch does. Its flags are the union of what the branches declare, and
  // composing them here keeps the requirement for semantics in the runtime pipeline.
  if (typeof predicate !== 'function')
    throw new TypeError('Expected the predicate to be a function')
  requireInstance(instance)
  const selected = branchOf(thenBranch)
  const alternative = elseBranch === undefined ? undefined : branchOf(elseBranch)
  const branches = compose(selected, alternative ?? compose())
  const policy: Policy<unknown> = Object.freeze({
    name: 'conditional',
    instance,
    requiresSemantics: branches.policies.some(
      ({ requiresSemantics }) => requiresSemantics === true,
    ),
    suppliesValue: branches.policies.some(canChangeValues),
    async wrap<T>(context: PolicyContext, next: Continuation<T>): Promise<Outcome<unknown>> {
      const decision = inspectCallback(predicate(context), context)
      const matches = decision.kind === 'ready' ? decision.value : await decision.promise
      // The kernel answers with the interruption and starts nothing.
      if (isInterrupted(context)) return next()
      const report = (branch: ConditionalEvent['payload']['branch']): void =>
        context.emitEvent('policy.custom.conditional.selected', () => Object.freeze({ branch }))
      if (matches) {
        report('then')
        return next.through(selected)
      }
      if (alternative) {
        report('else')
        return next.through(alternative)
      }
      report('none')
      return next()
    },
  })
  // Only one branch runs, so an observer that both share must not count its events twice.
  return compose(policy).observe(...new Set(branches.observers))
}

function canChangeValues({
  transform,
  suppliesValue,
}: {
  readonly transform?: boolean
  readonly suppliesValue?: boolean | undefined
}): boolean {
  return transform === true || suppliesValue === true
}

function branchOf(layer: Policy<unknown> | Pipeline<unknown>): Pipeline<unknown> {
  const candidate: unknown = layer
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    !('wrap' in candidate ? typeof candidate.wrap === 'function' : 'policies' in candidate)
  ) {
    throw new TypeError('Expected each branch to be a policy or a pipeline')
  }
  return compose(layer)
}
