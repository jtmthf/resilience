import type {
  AttemptContext,
  CollectingPolicy,
  ExecutionOptions,
  ExplicitPipeline,
  OperationSemantics,
  Pipeline,
  Policy,
  TransformPipeline,
  TransformPolicy,
} from '@resiliencejs/core'
import type { Result, ResultAsync } from 'neverthrow'
import type { ExhaustedError, TimedOutError, UnsafeToRepeatError } from './errors.js'

type AnyPipeline = Pipeline<unknown> | TransformPipeline<never, unknown, unknown>

/** A policy or a pipeline, as `compose` accepts. */
export type Runnable =
  | Policy<unknown>
  | TransformPolicy<never, unknown>
  | AnyPipeline
  | ExplicitPipeline<AnyPipeline>

type AnyResult = Result<unknown, unknown>

/** A `Result`, a `ResultAsync` or a promise of a `Result`. */
export type Returned = AnyResult | ResultAsync<unknown, unknown> | PromiseLike<AnyResult>

/** Work that is called with the context of each attempt. */
export type ResultWork<R = Returned> = (context: AttemptContext) => R

/** The value that policies receive when the work returns an `ok`. */
export type ValueOf<R> = Awaited<R> extends Result<infer T, unknown> ? Awaited<T> : never

/** The value inside an `err` that the work returns. */
export type ErrorOf<R> = Awaited<R> extends Result<unknown, infer E> ? E : never

// TypeScript checks a predicate declared elsewhere before it infers the result of work that
// reads its context. R is then still its constraint, whose unknown errors would rule out any
// predicate that expects specific ones.
type AskedAbout<R> = [Returned] extends [R] ? never : ErrorOf<R>

// Distributes over a choice between pipelines, as the execution methods in core do. A policy
// that supplies nothing comes first, because one that omits `supplied` would infer unknown.
type Route<P, T> =
  P extends ExplicitPipeline<infer Inner>
    ? Route<Inner, T>
    : P extends CollectingPolicy<infer Input>
      ? Transformed<T, Input, { output: T[]; values: T | T[] }>
      : P extends TransformPipeline<infer Input, infer Output, infer Values>
        ? Transformed<T, Input, { output: Output; values: Values }>
        : P extends TransformPolicy<infer Input, infer Output>
          ? Transformed<T, Input, { output: Output; values: Input | Output }>
          : P extends Pipeline | Policy
            ? { output: T; values: T; accepts: true }
            : P extends Pipeline<infer Added> | Policy<infer Added>
              ? { output: T | Added; values: T | Added; accepts: true }
              : never

type Transformed<T, Input, Path> = Path & { accepts: [T] extends [Input] ? true : false }

/** What the pipeline returns for work whose `ok` holds `T`. */
export type OutputOf<P, T> = Awaited<Route<P, T>['output']>

/** Rejects work whose value the pipeline cannot take, while still typing its context. */
export type Accepted<P, R> = false extends Route<P, ValueOf<R>>['accepts']
  ? ResultWork<never>
  : unknown

/** Requires semantics if any of the possible pipelines has a policy that needs them. */
export type Declaration<P> = [
  Extract<
    P,
    | { readonly requiresSemantics: true }
    | { readonly policies: unknown; readonly requiresSemantics: boolean }
  >,
] extends [never]
  ? unknown
  : { readonly semantics: OperationSemantics }

export interface ExecuteResultOptions<R, P> extends ExecutionOptions<
  Route<P, ValueOf<R>>['values']
> {
  /** The policy or pipeline to run the work through. */
  readonly pipeline: P
  /**
   * Whether another attempt might help after an `err`. Asked once for each `err` that the
   * pipeline is still waiting for. If this throws, the operation ends and rejects with the error.
   */
  readonly retryable: (error: AskedAbout<R>) => boolean
}

/** What `executeResult` returns for work that returns `R`. */
export type ExecutedResult<R, P> = Result<
  OutputOf<P, ValueOf<R>>,
  | ErrorOf<R>
  | ExhaustedError<ErrorOf<R>>
  | UnsafeToRepeatError<ErrorOf<R>>
  | TimedOutError<ErrorOf<R>>
>
