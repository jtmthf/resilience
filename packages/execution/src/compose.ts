import type { ClassifiedOutcome } from './classification.js'
import type { LifecycleObserver } from './events.js'
import type { ExecutionHandle } from './handle.js'
import { launch, type ExecutionOptions } from './launch.js'
import type { Outcome } from './outcome.js'
import type { Policy, TransformPolicy } from './policy.js'
import type { Operation } from './operation.js'
import type { OperationSemantics } from './semantics.js'
import type { Work } from './work.js'

function unwrap<T>(outcome: Outcome<T>): T {
  if (outcome.kind !== 'success') throw outcome.error
  return outcome.value
}

export function start<T>(
  work: Work<T> | Operation<T>,
  options: ExecutionOptions<Awaited<T>> = {},
): ExecutionHandle<Awaited<T>> {
  return compose().start(work, options)
}

export function executeOutcome<T>(
  work: Work<T> | Operation<T>,
  options: ExecutionOptions<Awaited<T>> = {},
): Promise<ClassifiedOutcome<Awaited<T>>> {
  return compose().executeOutcome(work, options)
}

export function execute<T>(
  work: Work<T> | Operation<T>,
  options: ExecutionOptions<Awaited<T>> = {},
): Promise<Awaited<T>> {
  return compose().execute(work, options)
}

export interface Pipeline {
  /** Every policy, including those from nested pipelines, outermost first. */
  readonly policies: readonly Policy[]
  /** Pipeline observers, after runtime observers and before execution observers. */
  readonly observers: readonly LifecycleObserver[]
  /** Returns a pipeline with additional observers, leaving this pipeline unchanged. */
  observe(...observers: readonly LifecycleObserver[]): Pipeline
  readonly start: typeof start
  readonly execute: typeof execute
  readonly executeOutcome: typeof executeOutcome
}

type AnyPolicy = Policy | TransformPolicy<never, unknown>
type AnyPipeline = Pipeline | TransformPipeline<never, unknown, unknown>
type Composable = AnyPolicy | AnyPipeline | ExplicitPipeline<AnyPipeline>

type CompatibleWork<T, Input> = (Work<T> | Operation<T>) &
  ([Awaited<T>] extends [Input] ? unknown : never)

/** Classifiers may see work, intermediate values and the final answer. */
export interface TransformPipeline<Input, Output, Values = Input | Output> {
  readonly policies: readonly AnyPolicy[]
  /** Pipeline observers, after runtime observers and before execution observers. */
  readonly observers: readonly LifecycleObserver[]
  /** Returns a pipeline with additional observers, leaving this pipeline unchanged. */
  readonly observe: (
    ...observers: readonly LifecycleObserver[]
  ) => TransformPipeline<Input, Output, Values>
  readonly start: <T>(
    work: CompatibleWork<T, Input>,
    options?: ExecutionOptions<Values>,
  ) => ExecutionHandle<Output>
  readonly execute: <T>(
    work: CompatibleWork<T, Input>,
    options?: ExecutionOptions<Values>,
  ) => Promise<Awaited<Output>>
  readonly executeOutcome: <T>(
    work: CompatibleWork<T, Input>,
    options?: ExecutionOptions<Values>,
  ) => Promise<ClassifiedOutcome<Output>>
}

type ExplicitOptions<T> = ExecutionOptions<T> & { readonly semantics: OperationSemantics }

// Distribute over alternatives before forming the call signatures. A union of
// overloaded methods would prevent even valid calls on a mixed pipeline.
type PipelineResult<P, T> = P extends Pipeline
  ? Awaited<T>
  : P extends TransformPipeline<infer _Input, infer Output, infer _Values>
    ? Output
    : never
type ClassifierValues<P, T> = P extends Pipeline
  ? Awaited<T>
  : P extends TransformPipeline<infer _Input, infer _Output, infer Values>
    ? Values
    : never
type Accepts<P, T> = P extends Pipeline
  ? true
  : P extends TransformPipeline<infer Input, infer _Output, infer _Values>
    ? [Awaited<T>] extends [Input]
      ? true
      : false
    : false
type Checked<P, T> = false extends Accepts<P, T> ? never : unknown

interface ExplicitPipeline<P extends AnyPipeline> {
  readonly requiresSemantics: boolean
  readonly policies: P['policies']
  readonly observers: readonly LifecycleObserver[]
  observe(...observers: readonly LifecycleObserver[]): ExplicitPipeline<P>
  readonly start: {
    <T>(
      work: Operation<T> & Checked<P, T>,
      options?: ExecutionOptions<ClassifierValues<P, T>>,
    ): ExecutionHandle<PipelineResult<P, T>>
    <T>(
      work: (Work<T> | Operation<T>) & Checked<P, T>,
      options: ExplicitOptions<ClassifierValues<P, T>>,
    ): ExecutionHandle<PipelineResult<P, T>>
  }
  readonly execute: {
    <T>(
      work: Operation<T> & Checked<P, T>,
      options?: ExecutionOptions<ClassifierValues<P, T>>,
    ): Promise<Awaited<PipelineResult<P, T>>>
    <T>(
      work: (Work<T> | Operation<T>) & Checked<P, T>,
      options: ExplicitOptions<ClassifierValues<P, T>>,
    ): Promise<Awaited<PipelineResult<P, T>>>
  }
  readonly executeOutcome: {
    <T>(
      work: Operation<T> & Checked<P, T>,
      options?: ExecutionOptions<ClassifierValues<P, T>>,
    ): Promise<ClassifiedOutcome<PipelineResult<P, T>>>
    <T>(
      work: (Work<T> | Operation<T>) & Checked<P, T>,
      options: ExplicitOptions<ClassifierValues<P, T>>,
    ): Promise<ClassifiedOutcome<PipelineResult<P, T>>>
  }
}

// Fold from outside in. Each new output must fit the previous input.
// Keep invalid branches visible when a layer is a union. Using never would
// discard the incompatible alternative and accept the remaining pipeline.
type Connect<Outer, Input, Output, Values> = Outer extends Pipeline
  ? TransformPipeline<Input, Output, Values>
  : Outer extends TransformPipeline<infer Required, infer Result, infer Seen>
    ? [Output] extends [Required]
      ? TransformPipeline<Input, Result, Seen | Values>
      : false
    : false

type Composed<Layers, Outer = Pipeline> = Layers extends readonly [infer Head, ...infer Tail]
  ? Head extends ExplicitPipeline<infer Inner>
    ? Composed<[Inner, ...Tail], Outer>
    : Head extends Pipeline
      ? Composed<Tail, Outer>
      : Head extends TransformPolicy<infer Input, infer Output>
        ? Composed<Tail, Connect<Outer, Input, Output, Input | Output>>
        : Head extends TransformPipeline<infer Input, infer Output, infer Values>
          ? Composed<Tail, Connect<Outer, Input, Output, Values>>
          : Composed<Tail, Outer>
  : Layers extends readonly (Policy | Pipeline | ExplicitPipeline<Pipeline>)[]
    ? Outer
    : false

type WithRequirements<Layers extends readonly Composable[], P = Composed<Layers>> =
  Extract<
    Layers[number],
    | { readonly policies: readonly AnyPolicy[]; readonly requiresSemantics: boolean }
    | { readonly requiresSemantics: true }
  > extends never
    ? P
    : [P] extends [AnyPipeline]
      ? ExplicitPipeline<P>
      : never

/**
 * Nests policies around work in the order given, outermost first. A pipeline
 * among the layers contributes its policies and observers in place.
 */
export function compose<const Layers extends readonly Composable[]>(
  ...layers: Layers & (false extends Composed<Layers> ? never : unknown)
): WithRequirements<Layers>
export function compose(...layers: readonly Composable[]): unknown {
  // createPipeline always returns every Pipeline method, though its own return type
  // doesn't check that. Composed only describes the values those methods carry, and
  // the public signature rejects layers that don't connect.
  return createPipeline(
    Object.freeze(layers.flatMap((layer) => ('wrap' in layer ? [layer] : layer.policies))),
    Object.freeze(layers.flatMap((layer) => ('wrap' in layer ? [] : layer.observers))),
  )
}

function createPipeline(
  policies: readonly AnyPolicy[],
  observers: readonly LifecycleObserver[],
): unknown {
  return Object.freeze({
    policies,
    observers,
    get requiresSemantics() {
      return policies.some((policy) => policy.requiresSemantics === true)
    },
    observe(...additional: readonly LifecycleObserver[]) {
      return createPipeline(policies, Object.freeze([...observers, ...additional]))
    },
    start(work: Work<unknown> | Operation<unknown>, options: ExecutionOptions = {}) {
      return launch({ policies, observers, work, options })
    },
    async executeOutcome(
      work: Work<unknown> | Operation<unknown>,
      options: ExecutionOptions = {},
    ): Promise<ClassifiedOutcome<unknown>> {
      return launch({ policies, observers, work, options }).outcome
    },
    async execute(
      work: Work<unknown> | Operation<unknown>,
      options: ExecutionOptions = {},
    ): Promise<unknown> {
      return unwrap(await launch({ policies, observers, work, options }).outcome)
    },
  })
}
