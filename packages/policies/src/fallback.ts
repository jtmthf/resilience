import {
  failure,
  success,
  UnsafeRepetitionError,
  type ClassifiedOutcome,
  type ExecutionContext,
  type Outcome,
  type OutcomeKind,
  type PolicyContext,
  type PolicyEvent,
} from '@resiliencejs/execution'
import { isInterrupted, defineReaction } from '@resiliencejs/execution/internal'
import { inspectCallback } from './callback.js'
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
  return recoverWith(() => value, { ...options, constant: { value } })
}

function isProvider(source: unknown): source is FallbackProvider<unknown> {
  return typeof source === 'function'
}

function recoverWith<Value>(
  provider: FallbackProvider<Value>,
  {
    instance,
    when = isRecoverable,
    constant,
  }: FallbackOptions & { readonly constant?: { readonly value: Value } } = {},
): ExecutablePolicy<Awaited<Value>> {
  if (typeof when !== 'function') throw new TypeError('Expected when to be a function')
  // Only a predicate or provider from the application could look at anything.
  const isPrivate = constant !== undefined && when === isRecoverable
  return executable(
    defineReaction<Awaited<Value>>({
      name: 'fallback',
      instance,
      suppliesValue: true,
      isPrivate,
      answer(outcome) {
        if (when !== isRecoverable) return undefined
        if (!isRecoverable(outcome)) return outcome
        return constant && isPlain(constant.value) ? success(constant.value) : undefined
      },
      respond(outcome, call) {
        const { context } = call
        if (isInterrupted(context)) return outcome
        const decision = inspectCallback(when(outcome, context), context)
        if (decision.kind === 'ready')
          return decision.value ? supply(provider, { outcome, context }) : outcome
        return decision.promise.then((isSelected) =>
          isSelected ? supply(provider, { outcome, context }) : outcome,
        )
      },
    }),
  )
}

/** Whether awaiting the value would give the same value. */
function isPlain<Value>(value: Value): value is Value & Awaited<Value> {
  return (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function') ||
    !('then' in value)
  )
}

/** Replaces an outcome with what the provider supplies, waiting only if it returned a promise. */
function supply<T, Value>(
  provider: FallbackProvider<Value>,
  { outcome, context }: { readonly outcome: ClassifiedOutcome<T>; readonly context: PolicyContext },
): Outcome<T | Awaited<Value>> | Promise<Outcome<T | Awaited<Value>>> {
  const report = (result: 'selected' | 'succeeded' | 'failed'): void =>
    context.emitEvent(`policy.custom.fallback.${result}`, () =>
      Object.freeze({ recovered: outcome.kind }),
    )
  function succeed(value: Awaited<Value>): Outcome<Awaited<Value>> {
    if (!isInterrupted(context)) report('succeeded')
    return success(value)
  }
  function fail(error: unknown): Outcome<never> {
    if (isInterrupted(context)) {
      const signal: { readonly reason: unknown } = context.signal
      // The kernel recognizes a thrown reason as its own interruption.
      if (error === signal.reason) throw error
    } else {
      report('failed')
    }
    return failure(error)
  }
  report('selected')
  // An observer or the predicate can end the operation before the provider runs.
  if (isInterrupted(context)) return outcome
  try {
    const supplied = inspectCallback(provider(outcome, context), context)
    return supplied.kind === 'ready'
      ? succeed(supplied.value)
      : supplied.promise.then(succeed, fail)
  } catch (error) {
    return fail(error)
  }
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
