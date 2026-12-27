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
} from '@resiliencejs/execution'
import { isInterrupted } from '@resiliencejs/execution/internal'
import { inspectCallback } from './callback.js'
import { requireInstance } from './executable.js'

export interface ConditionalOptions<
  Use extends Composable = Composable,
  Otherwise extends Composable | undefined = Composable | undefined,
> {
  /** Runs when the predicate is true. */
  readonly use: Use
  /** Runs when the predicate is false. Without it, the call passes through unchanged. */
  readonly otherwise?: Otherwise | undefined
  /** Distinguishes this policy from other conditional policies. */
  readonly instance?: string | undefined
}

/** Reports which branch the predicate selected, before that branch runs. */
export type ConditionalEvent = PolicyEvent<
  'policy.custom.conditional.selected',
  {
    /** `none` when the predicate was false and there was no alternative. */
    readonly branch: 'use' | 'otherwise' | 'none'
  }
>

type AnyBranch = Policy<unknown> | Pipeline<unknown>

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
  Use extends Composable,
  Otherwise extends Composable | undefined = undefined,
> = Choice<
  | ComposedPipeline<readonly [Use]>
  | (Otherwise extends Composable ? ComposedPipeline<readonly [Otherwise]> : Pipeline)
>

/**
 * Runs one of two branches, each a policy or a pipeline, as if it were composed in this
 * position. The predicate is evaluated once each time the policy is entered, so a retry
 * outside it chooses again. If it is false and there is no alternative, the call passes
 * through unchanged.
 *
 * Observers of either branch receive the events of the whole operation, whichever branch
 * runs, just as they do when a pipeline is nested in another. An observer
 * attached more than once, such as to both branches, receives each event once.
 *
 * @throws {TypeError} if the predicate is not a function, a branch is neither a policy
 * nor a pipeline, or the instance is not a string.
 */
export function when<Use extends Composable, Otherwise extends Composable | undefined>(
  predicate: (context: ExecutionContext) => boolean | PromiseLike<boolean>,
  options: ConditionalOptions<Use> & { readonly otherwise: Otherwise },
): Conditional<Use, Otherwise>
// Inferring from an optional property drops undefined, which would hide the pass-through.
export function when<Use extends Composable, Otherwise extends Composable | undefined = undefined>(
  predicate: (context: ExecutionContext) => boolean | PromiseLike<boolean>,
  options: ConditionalOptions<Use, Otherwise>,
): Conditional<Use, Otherwise | undefined>
export function when(
  predicate: (context: ExecutionContext) => boolean | PromiseLike<boolean>,
  { use, otherwise, instance }: ConditionalOptions<AnyBranch, AnyBranch | undefined>,
): unknown {
  // Conditional describes a pipeline of the one policy below, which returns what the
  // selected branch does. Its flags are the union of what the branches declare, and
  // composing them here keeps the requirement for semantics in the runtime pipeline.
  if (typeof predicate !== 'function')
    throw new TypeError('Expected the predicate to be a function')
  requireInstance(instance)
  const selected = branchOf(use)
  const alternative = otherwise === undefined ? undefined : branchOf(otherwise)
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
        report('use')
        return next.through(selected)
      }
      if (alternative) {
        report('otherwise')
        return next.through(alternative)
      }
      report('none')
      return next()
    },
  })
  // Only one branch runs, so an observer on both must not count its events twice.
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

function branchOf(layer: AnyBranch): Pipeline<unknown> {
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
