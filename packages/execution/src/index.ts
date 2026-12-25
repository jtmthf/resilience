import {
  createCancellationScope,
  type CancellationScope,
  type CancellationScopeOptions,
} from '@resilience/cancellation'
import type { MonotonicInstant, TimeSource } from '@resilience/time'
import { systemTimeSource } from '@resilience/time/system'

import { Attributes, type AttributeKey } from './attributes.js'
export { Attributes, AttributeKey } from './attributes.js'

export interface ExecutionRuntime {
  readonly time: TimeSource
  /** Uniform samples in [0, 1), compatible with schedule random sources. */
  readonly random: { next(): number }
  /** Supply a distinct opaque identity for each operation and attempt. */
  readonly generateId: () => symbol
}

const systemRandom = Object.freeze({ next: () => Math.random() })

export interface ExecutionOptions extends Pick<CancellationScopeOptions, 'signal' | 'deadline'> {
  /** Attach to a live context, inheriting its cancellation and deadline. */
  readonly parent?: ExecutionContext | undefined
  readonly attributes?: Attributes | undefined
  readonly runtime?: Partial<ExecutionRuntime> | undefined
  readonly name?: string | undefined
  readonly dependency?: string | undefined
}

/** Shared operation metadata and branch-local attribute bindings. */
export interface ExecutionContext extends Pick<CancellationScope, 'signal' | 'deadline'> {
  readonly attributes: Attributes
  withAttribute<T>(key: AttributeKey<T>, value: T): ExecutionContext
  readonly runtime: ExecutionRuntime
  readonly operation: {
    readonly name: string | undefined
    readonly dependency: string | undefined
    readonly id: symbol
    readonly startedAt: MonotonicInstant
  }
}

export interface AttemptContext extends ExecutionContext {
  withAttribute<T>(key: AttributeKey<T>, value: T): AttemptContext
  readonly attempt: {
    readonly id: symbol
    readonly operationId: symbol
    readonly number: number
    readonly type: 'initial'
    readonly startedAt: MonotonicInstant
  }
}

const scopes = new WeakMap<ExecutionContext, CancellationScope>()

type Work<T> = (context: AttemptContext) => T

export type Outcome<T> =
  | { readonly kind: 'success'; readonly value: T }
  | { readonly kind: 'failure'; readonly error: unknown }
  | { readonly kind: 'cancelled'; readonly error: unknown }
  | { readonly kind: 'timeout'; readonly error: unknown }

function interruption(scope: CancellationScope): Outcome<never> | undefined {
  const cancellation = scope.cancellation
  if (!cancellation) return undefined
  const { source, reason } = cancellation
  return { kind: source === 'deadline' ? 'timeout' : 'cancelled', error: reason }
}

export async function executeOutcome<T>(
  work: Work<T>,
  options: ExecutionOptions = {},
): Promise<Outcome<Awaited<T>>> {
  const { parent } = options
  const parentScope = parent && scopes.get(parent)
  if (parent && !parentScope) throw new TypeError('Expected a parent execution context')
  const services = options.runtime
  const runtime: ExecutionRuntime = Object.freeze({
    time: services?.time ?? parent?.runtime.time ?? systemTimeSource,
    random: services?.random ?? parent?.runtime.random ?? systemRandom,
    generateId: services?.generateId?.bind(services) ?? parent?.runtime.generateId ?? Symbol,
  })
  const operation = Object.freeze({
    id: runtime.generateId(),
    name: options.name,
    dependency: options.dependency,
    startedAt: runtime.time.monotonicNow(),
  })
  const scope = createCancellationScope({
    parent: parentScope,
    signal: options.signal,
    deadline: options.deadline,
    time: runtime.time,
  })
  try {
    const cancelled = interruption(scope)
    if (cancelled) return cancelled
    const attempt = Object.freeze({
      id: runtime.generateId(),
      operationId: operation.id,
      number: 1,
      type: 'initial',
      startedAt: runtime.time.monotonicNow(),
    })
    function derive(attributes: Attributes): AttemptContext {
      const branch = Object.freeze({
        signal: scope.signal,
        deadline: scope.deadline,
        operation,
        attempt,
        runtime,
        attributes,
        withAttribute<V>(key: AttributeKey<V>, value: V) {
          return derive(attributes.with(key, value))
        },
      })
      scopes.set(branch, scope)
      return branch
    }
    const context = derive(options.attributes ?? parent?.attributes ?? new Attributes())
    // Only the listener contract is needed with ECMAScript-only declarations.
    const signal: {
      addEventListener(type: 'abort', listener: () => void, options: { once: true }): void
    } = context.signal
    const abort = new Promise<Outcome<never>>((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          const outcome = interruption(scope)
          if (outcome) resolve(outcome)
        },
        { once: true },
      )
    })
    async function invoke(): Promise<Outcome<Awaited<T>>> {
      const before = interruption(scope)
      if (before) return before
      let outcome: Outcome<Awaited<T>>
      try {
        outcome = { kind: 'success', value: await work(context) }
      } catch (error) {
        outcome = { kind: 'failure', error }
      }
      // Reading cancellation enforces overdue deadlines even before timer delivery.
      return interruption(scope) ?? outcome
    }
    return await Promise.race([abort, invoke()])
  } finally {
    scope.dispose()
  }
}

export async function execute<T>(
  work: Work<T>,
  options: ExecutionOptions = {},
): Promise<Awaited<T>> {
  const outcome = await executeOutcome(work, options)
  if (outcome.kind !== 'success') throw outcome.error
  return outcome.value
}

export interface Pipeline {
  readonly execute: typeof execute
  readonly executeOutcome: typeof executeOutcome
}

export function compose(): Pipeline {
  return Object.freeze({ execute, executeOutcome })
}
