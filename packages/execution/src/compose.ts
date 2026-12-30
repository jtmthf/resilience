import type { ClassifiedOutcome } from './classification.js'
import type { LifecycleObserver } from './events.js'
import type { ExecutionHandle } from './handle.js'
import { runToValue } from './deferred.js'
import { run, start as launch, type ExecutionOptions } from './launch.js'
import { Plan } from './plan.js'
import type { Conversion, Policy, TransformPolicy } from './policy.js'
import type { Operation } from './operation.js'
import type { OperationSemantics } from './semantics.js'
import type { Work } from './work.js'

export function start<T>(
  work: Work<T> | Operation<T>,
  options?: ExecutionOptions<Awaited<T>>,
): ExecutionHandle<Awaited<T>> {
  return EMPTY.start(work, options)
}

export function executeOutcome<T>(
  work: Work<T> | Operation<T>,
  options?: ExecutionOptions<Awaited<T>>,
): Promise<ClassifiedOutcome<Awaited<T>>> {
  return EMPTY.executeOutcome(work, options)
}

export function execute<T>(
  work: Work<T> | Operation<T>,
  options?: ExecutionOptions<Awaited<T>>,
): Promise<Awaited<T>> {
  return EMPTY.execute(work, options)
}

function frozen<T>(outcome: ClassifiedOutcome<T>): ClassifiedOutcome<T> {
  return Object.freeze(outcome)
}

/** Runs any work. The result is the work's value or an `Added` one that a policy supplied. */
export interface Pipeline<Added = never> {
  /** Every policy, including those from nested pipelines, outermost first. */
  readonly policies: readonly Policy<Added>[]
  /**
   * Never present. TypeScript ignores `Added` when it compares the generic methods below,
   * so without this it would accept one pipeline as another that supplies something else.
   */
  readonly supplied?: { readonly value: Added }
  /**
   * Never present. Tells this pipeline from one that transforms values, so that
   * `Continuation.through` cannot mistake a choice between them for a transformation.
   */
  readonly conversion?: 'none'
  /** Pipeline observers, after runtime observers and before execution observers. */
  readonly observers: readonly LifecycleObserver[]
  /** Returns a pipeline with additional observers, leaving this pipeline unchanged. */
  observe(...observers: readonly LifecycleObserver[]): Pipeline<Added>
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

type AnyPolicy = Policy<unknown> | TransformPolicy<never, unknown>
type AnyPipeline = Pipeline<unknown> | TransformPipeline<never, unknown, unknown>
/** Anything that {@link compose} accepts as a layer. */
export type Composable = AnyPolicy | AnyPipeline | ExplicitPipeline<AnyPipeline>

type CompatibleWork<T, Input> = (Work<T> | Operation<T>) &
  ([Awaited<T>] extends [Input] ? unknown : never)

/** Classifiers may see work, intermediate values and the final answer. */
export interface TransformPipeline<Input, Output, Values = Input | Output> {
  readonly policies: readonly AnyPolicy[]
  /**
   * Never present. TypeScript cannot infer both sides from the generic methods below,
   * so `Continuation.through` infers them from here.
   */
  readonly conversion?: Conversion<Input, Output>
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

// Distribute over alternatives before forming the call signatures. A union of
// overloaded methods would prevent even valid calls on a mixed pipeline.
type Branch<P, T> =
  P extends Pipeline<infer Added>
    ? { result: Awaited<T> | Added; values: Awaited<T> | Added; accepts: true }
    : P extends TransformPipeline<infer Input, infer Output, infer Values>
      ? { result: Output; values: Values; accepts: [Awaited<T>] extends [Input] ? true : false }
      : never

// No work that returns an unacceptable value matches Work<never>. Unlike never, it still
// types the context of inline work, whose result is unknown until its parameters are.
type Checked<P, T> = false extends Branch<P, T>['accepts'] ? Work<never> : unknown

interface ExecutionResults<Result> {
  start: ExecutionHandle<Result>
  execute: Promise<Awaited<Result>>
  executeOutcome: Promise<ClassifiedOutcome<Result>>
}

type WorkValue<W> = W extends Operation<infer T> | Work<infer T> ? T : never

// A union of methods can lose the required options tuple. Also infer the
// supplied semantics and constrain work itself so that omission is rejected
// even when calling a choice between two explicit pipelines directly.
type ExplicitMethod<P, Method extends keyof ExecutionResults<unknown>> = <
  W extends Operation<unknown> | Work<unknown>,
  S extends OperationSemantics | undefined = undefined,
>(
  work: W &
    Checked<P, WorkValue<W>> &
    ([S] extends [OperationSemantics] ? unknown : Operation<unknown>),
  ...options: [options?: { semantics?: S } & ExecutionOptions<Branch<P, WorkValue<W>>['values']>] &
    ([W] extends [Operation<unknown>] ? unknown : [{ semantics: OperationSemantics }])
) => ExecutionResults<Branch<P, WorkValue<W>>['result']>[Method]

export interface ExplicitPipeline<P extends AnyPipeline> {
  readonly requiresSemantics: boolean
  readonly policies: P['policies']
  /** Never present. Carries the conversion of the pipeline, if it transforms values. */
  readonly conversion?: P extends TransformPipeline<infer Input, infer Output, infer _Values>
    ? Conversion<Input, Output>
    : 'none'
  readonly observers: readonly LifecycleObserver[]
  observe(...observers: readonly LifecycleObserver[]): ExplicitPipeline<P>
  readonly start: ExplicitMethod<P, 'start'>
  readonly execute: ExplicitMethod<P, 'execute'>
  readonly executeOutcome: ExplicitMethod<P, 'executeOutcome'>
}

// Fold from outside in. Each new output must fit the previous input.
// Keep invalid branches visible when a layer is a union. Using never would
// discard the incompatible alternative and accept the remaining pipeline.
type Connect<Outer, Input, Output, Values> =
  Outer extends Pipeline<infer Added>
    ? TransformPipeline<Input, Output | Added, Values | Added>
    : Outer extends TransformPipeline<infer Required, infer Result, infer Seen>
      ? [Output] extends [Required]
        ? TransformPipeline<Input, Result, Seen | Values>
        : false
      : false

// An enclosing transform must accept a supplied value just as it accepts the work's.
type Supply<Outer, Added> =
  Outer extends Pipeline<infer Existing>
    ? Pipeline<Existing | Added>
    : Outer extends TransformPipeline<infer Required, infer _Result, infer _Seen>
      ? [Added] extends [Required]
        ? Outer
        : false
      : false

// Match a policy that supplies nothing first. A class or object literal can omit
// the member that Added is inferred from, which would leave it unknown.
type Composed<Layers, Outer = Pipeline> = Layers extends readonly [infer Head, ...infer Tail]
  ? Head extends ExplicitPipeline<infer Inner>
    ? Composed<[Inner, ...Tail], Outer>
    : Head extends Pipeline | Policy
      ? Composed<Tail, Outer>
      : Head extends Pipeline<infer Added> | Policy<infer Added>
        ? Composed<Tail, Supply<Outer, Added>>
        : Head extends TransformPolicy<infer Input, infer Output>
          ? Composed<Tail, Connect<Outer, Input, Output, Input | Output>>
          : Head extends TransformPipeline<infer Input, infer Output, infer Values>
            ? Composed<Tail, Connect<Outer, Input, Output, Values>>
            : Composed<Tail, Outer>
  : Layers extends readonly (Policy | Pipeline | ExplicitPipeline<Pipeline>)[]
    ? Outer
    : // Any order of policies that only supply values gives the same result type.
      Layers extends readonly (
          | Policy<infer Added>
          | Pipeline<infer Added>
          | ExplicitPipeline<Pipeline<infer Added>>
        )[]
      ? Supply<Outer, Added>
      : false

/** The pipeline that {@link compose} returns for these layers. */
export type ComposedPipeline<Layers extends readonly Composable[], P = Composed<Layers>> =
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
): ComposedPipeline<Layers>
export function compose(...layers: readonly Composable[]): unknown {
  // Composed checks that the flattened policies connect and describes their results.
  // The pipeline and launch both inspect those same policies, preserved by observe.
  // All three methods accept either declaration form and launch validates it before
  // work starts, including when the static types hide a policy's requirement.
  return new ComposedPolicies(
    Object.freeze(layers.flatMap((layer) => ('wrap' in layer ? [layer] : layer.policies))),
    Object.freeze(layers.flatMap((layer) => ('wrap' in layer ? [] : layer.observers))),
  )
}

type AnyWork = Work<unknown> | Operation<unknown>

/**
 * A class rather than an object literal, because the getters of a literal, with all that they
 * captured, stay in memory until V8 runs a full collection. That is costly for a caller that
 * composes a pipeline for each call. The methods are fields, so that one can be destructured.
 */
class ComposedPolicies {
  readonly policies: readonly AnyPolicy[]
  readonly observers: readonly LifecycleObserver[]
  readonly observe: (...additional: readonly LifecycleObserver[]) => ComposedPolicies
  readonly start: (work: AnyWork, options?: ExecutionOptions) => ExecutionHandle<unknown>
  readonly execute: (work: AnyWork, options?: ExecutionOptions) => Promise<unknown>
  readonly executeOutcome: (
    work: AnyWork,
    options?: ExecutionOptions,
  ) => Promise<ClassifiedOutcome<unknown>>

  constructor(policies: readonly AnyPolicy[], observers: readonly LifecycleObserver[]) {
    const plan = new Plan(policies, observers)
    this.policies = policies
    this.observers = observers
    this.observe = (...additional): ComposedPolicies =>
      new ComposedPolicies(policies, Object.freeze([...observers, ...additional]))
    this.start = (work, options): ExecutionHandle<unknown> => launch({ plan, work, options })
    this.execute = (work, options): Promise<unknown> => runToValue({ plan, work, options })
    this.executeOutcome = (work, options): Promise<ClassifiedOutcome<unknown>> =>
      run({ plan, work, options }, frozen)
    Object.freeze(this)
  }

  get requiresSemantics(): boolean {
    return this.policies.some((policy) => policy.requiresSemantics === true)
  }
}

const EMPTY = compose()
