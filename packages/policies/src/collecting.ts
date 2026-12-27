import {
  compose,
  type AttemptContext,
  type ClassifiedOutcome,
  type ExecutionHandle,
  type ExecutionOptions,
  type Operation,
  type OperationSemantics,
  type TransformPolicy,
} from '@resilience/execution'
import { requireInstance } from './executable.js'

interface CollectedResults<T> {
  start: ExecutionHandle<T[]>
  execute: Promise<T[]>
  executeOutcome: Promise<ClassifiedOutcome<T[]>>
}

type InlineWork<T> = (context: AttemptContext) => T

// Work that returns the wrong type never matches InlineWork<never>, which unlike never still
// types the context of inline work while its result is being inferred. Pipelines do the same.
type Accepts<T, Input> = [Awaited<T>] extends [Input] ? unknown : InlineWork<never>

/** Infers the element type from the work, and needs semantics unless an operation declares them. */
interface CollectingMethod<Input, Method extends keyof CollectedResults<unknown>> {
  <T>(
    work: Operation<T> & Accepts<T, Input>,
    options?: ExecutionOptions<Awaited<T> | Awaited<T>[]>,
  ): CollectedResults<Awaited<T>>[Method]
  <T>(
    work: (InlineWork<T> | Operation<T>) & Accepts<T, Input>,
    options: ExecutionOptions<Awaited<T> | Awaited<T>[]> & {
      readonly semantics: OperationSemantics
    },
  ): CollectedResults<Awaited<T>>[Method]
}

/**
 * A policy that returns an array of the successful values it received. Each of its methods
 * runs work directly and infers the array from that work. A pipeline cannot infer it, so
 * there the array contains the `Input` stated when the policy was created.
 */
export interface CollectingPolicy<Input = unknown> extends TransformPolicy<Input, Input[]> {
  readonly requiresSemantics: true
  readonly start: CollectingMethod<Input, 'start'>
  readonly execute: CollectingMethod<Input, 'execute'>
  readonly executeOutcome: CollectingMethod<Input, 'executeOutcome'>
}

/** @throws {TypeError} if the policy's instance is not a string. */
export function collecting(
  policy: TransformPolicy<unknown, unknown[]> & { readonly requiresSemantics: true },
): CollectingPolicy
export function collecting(
  policy: TransformPolicy<unknown, unknown[]> & { readonly requiresSemantics: true },
): unknown {
  requireInstance(policy.instance)
  // The methods return unknown[] because composing loses the link to the work. The array holds
  // only values that the work returned, so its elements have the type that each call infers.
  const { start, execute, executeOutcome } = compose(policy)
  return Object.freeze({ ...policy, start, execute, executeOutcome })
}
