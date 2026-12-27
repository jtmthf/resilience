import type { ClassifiedOutcome } from './classification.js'
import type { LifecycleObserver } from './events.js'
import type { ExecutionHandle } from './handle.js'
import { launch, type ExecutionOptions } from './launch.js'
import type { Outcome } from './outcome.js'
import type { Policy, TransformPolicy, WideningPolicy } from './policy.js'
import type { Operation } from './operation.js'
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

type AnyPolicy = Policy | WideningPolicy<unknown> | TransformPolicy<never, unknown>
type Composable =
  | AnyPolicy
  | Pipeline
  | WideningPipeline<unknown>
  | TransformPipeline<never, unknown, unknown>

/** Accepts any work. Its result is the work's value or one that a policy added. */
export interface WideningPipeline<Added> {
  // No TransformPolicy belongs here, which also tells the two kinds of pipeline apart.
  readonly policies: readonly (Policy | WideningPolicy<unknown>)[]
  /** Pipeline observers, after runtime observers and before execution observers. */
  readonly observers: readonly LifecycleObserver[]
  /** Returns a pipeline with additional observers, leaving this pipeline unchanged. */
  readonly observe: (...observers: readonly LifecycleObserver[]) => WideningPipeline<Added>
  readonly start: <T>(
    work: Work<T> | Operation<T>,
    options?: ExecutionOptions<Awaited<T> | Added>,
  ) => ExecutionHandle<Awaited<T> | Added>
  readonly execute: <T>(
    work: Work<T> | Operation<T>,
    options?: ExecutionOptions<Awaited<T> | Added>,
  ) => Promise<Awaited<T> | Awaited<Added>>
  readonly executeOutcome: <T>(
    work: Work<T> | Operation<T>,
    options?: ExecutionOptions<Awaited<T> | Added>,
  ) => Promise<ClassifiedOutcome<Awaited<T> | Added>>
}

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

// Fold from outside in. Each new output must fit the previous input.
// Keep invalid branches visible when a layer is a union. Using never would
// discard the incompatible alternative and accept the remaining pipeline.
type Connect<Outer, Input, Output, Values> = Outer extends Pipeline
  ? TransformPipeline<Input, Output, Values>
  : Outer extends WideningPipeline<infer Added>
    ? TransformPipeline<Input, Output | Added, Values | Added>
    : Outer extends TransformPipeline<infer Required, infer Result, infer Seen>
      ? [Output] extends [Required]
        ? TransformPipeline<Input, Result, Seen | Values>
        : false
      : false

// The enclosing transform must accept an added value just as it accepts the work's.
type Widen<Outer, Added> = Outer extends Pipeline
  ? WideningPipeline<Added>
  : Outer extends WideningPipeline<infer Existing>
    ? WideningPipeline<Existing | Added>
    : Outer extends TransformPipeline<infer Required, infer _Result, infer _Seen>
      ? [Added] extends [Required]
        ? Outer
        : false
      : false

type Composed<Layers, Outer = Pipeline> = Layers extends readonly [infer Head, ...infer Tail]
  ? Head extends Pipeline
    ? Composed<Tail, Outer>
    : Head extends WideningPolicy<infer Added> | WideningPipeline<infer Added>
      ? Composed<Tail, Widen<Outer, Added>>
      : Head extends TransformPolicy<infer Input, infer Output>
        ? Composed<Tail, Connect<Outer, Input, Output, Input | Output>>
        : Head extends TransformPipeline<infer Input, infer Output, infer Values>
          ? Composed<Tail, Connect<Outer, Input, Output, Values>>
          : Composed<Tail, Outer>
  : Layers extends readonly (Policy | Pipeline)[]
    ? Outer
    : false

/**
 * Nests policies around work in the order given, outermost first. A pipeline
 * among the layers contributes its policies and observers in place.
 */
export function compose<const Layers extends readonly Composable[]>(
  ...layers: Layers & (false extends Composed<Layers> ? never : unknown)
): Composed<Layers>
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
