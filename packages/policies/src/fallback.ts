import {
  definePolicy,
  failure,
  success,
  UnsafeRepetitionError,
  type ClassifiedOutcome,
  type ExecutionContext,
  type OutcomeKind,
  type PolicyEvent,
} from '@resilience/execution'
import { inspectCallback, isInterrupted } from './callback.js'
import { executable, type ExecutablePolicy } from './executable.js'

/**
 * Produces a value in place of a downstream outcome. Only the policies around the
 * fallback govern it. Pass the context as `parent` to start a child operation.
 */
export type FallbackProvider<Value> = (
  outcome: ClassifiedOutcome<unknown>,
  context: ExecutionContext,
) => Value

export interface FallbackOptions {
  /** Distinguishes this policy from other fallbacks. */
  readonly instance?: string | undefined
  /**
   * Decides which outcomes to replace, including successful ones. By default a
   * fallback replaces application failures, failures and rejections supplied by
   * policies, and downstream timeouts. It passes through successes, cancellation,
   * refusals to repeat unsafely and unexpected policy exceptions.
   *
   * Not consulted once the fallback itself is cancelled or out of time.
   */
  readonly when?:
    | ((
        outcome: ClassifiedOutcome<unknown>,
        context: ExecutionContext,
      ) => boolean | PromiseLike<boolean>)
    | undefined
}

/**
 * Reports a decision to replace an outcome, then whether the provider supplied a
 * value. An interrupted provider reports neither result.
 */
export type FallbackEvent = PolicyEvent<
  `policy.custom.fallback.${'selected' | 'succeeded' | 'failed'}`,
  {
    /** The kind of outcome being replaced. */
    readonly recovered: OutcomeKind
  }
>

type AnyFunction = ((...args: never) => unknown) | (abstract new (...args: never) => unknown)

/**
 * Replaces an unsuccessful outcome with a value or the result of a provider. If the
 * provider throws or rejects, its error becomes the failure. Use {@link fallbackValue}
 * to supply a function as the value, or a value that might be one behind a type
 * such as unknown.
 */
export function fallback<Value>(
  provider: FallbackProvider<Value>,
  options?: FallbackOptions,
): ExecutablePolicy<Awaited<Value>>
export function fallback<Value>(
  value: Value & (Extract<Value, AnyFunction> extends never ? unknown : never),
  options?: FallbackOptions,
): ExecutablePolicy<Awaited<Value>>
export function fallback(source: unknown, options?: FallbackOptions): ExecutablePolicy<unknown> {
  // Either path awaits what a Value yields, so the result carries Awaited<Value>.
  // Every function takes the first overload and the second rejects functions.
  return isProvider(source) ? recoverWith(source, options) : fallbackValue(source, options)
}

/** Replaces an unsuccessful outcome with this value, even if it is a function. A promise is awaited. */
export function fallbackValue<Value>(
  value: Value,
  options?: FallbackOptions,
): ExecutablePolicy<Awaited<Value>> {
  return recoverWith(() => value, options)
}

function isProvider(source: unknown): source is FallbackProvider<unknown> {
  return typeof source === 'function'
}

function recoverWith<Value>(
  provider: FallbackProvider<Value>,
  { instance, when = isRecoverable }: FallbackOptions = {},
): ExecutablePolicy<Awaited<Value>> {
  if (typeof when !== 'function') throw new TypeError('Expected when to be a function')
  return executable(
    definePolicy<Awaited<Value>>({
      name: 'fallback',
      instance,
      suppliesValue: true,
      async wrap(context, next) {
        const outcome = await next()
        if (isInterrupted(context)) return outcome
        const decision = inspectCallback(when(outcome, context), context)
        const isSelected = decision.kind === 'ready' ? decision.value : await decision.promise
        if (!isSelected) return outcome

        const report = (result: 'selected' | 'succeeded' | 'failed'): void =>
          context.emitEvent(`policy.custom.fallback.${result}`, () =>
            Object.freeze({ recovered: outcome.kind }),
          )
        report('selected')
        // An observer or the predicate can end the operation before the provider runs.
        if (isInterrupted(context)) return outcome
        try {
          const supplied = inspectCallback(provider(outcome, context), context)
          const value = supplied.kind === 'ready' ? supplied.value : await supplied.promise
          if (!isInterrupted(context)) report('succeeded')
          return success(value)
        } catch (error) {
          if (isInterrupted(context)) {
            const signal: { readonly reason: unknown } = context.signal
            // The kernel recognizes a thrown reason as its own interruption.
            if (error === signal.reason) throw error
          } else {
            report('failed')
          }
          return failure(error)
        }
      },
    }),
  )
}

function isRecoverable(outcome: ClassifiedOutcome<unknown>): boolean {
  switch (outcome.kind) {
    case 'failure':
      return outcome.failureSource !== 'policy-exception'
    case 'rejected':
      return !UnsafeRepetitionError.is(outcome.error)
    case 'timeout':
      return true
    case 'success':
    case 'cancelled':
      return false
  }
}
