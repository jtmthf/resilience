import { AttemptScope } from './scope.js'
import {
  createCancellationScope,
  type CancellationScope,
  type CancellationScopeOptions,
} from '@resilience/cancellation'
import type { Duration } from '@resilience/time'
import { createQuiescence } from './quiescence.js'
import { systemTimeSource } from '@resilience/time/system'
import { Attributes, type AttributeKey } from './attributes.js'
import type { AttemptContext, ExecutionContext, ExecutionRuntime } from './context.js'
import {
  reportCleanupFailure,
  createLifecyclePublisher,
  type ObservationOptions,
} from './observation.js'
import type { Outcome } from './outcome.js'

export { Attributes, AttributeKey } from './attributes.js'
export type {
  AttemptContext,
  AttemptInfo,
  ExecutionContext,
  ExecutionResources,
  ExecutionRuntime,
  OperationInfo,
} from './context.js'
export type {
  CleanupDiagnostic,
  CleanupFailedEvent,
  AttemptSettledEvent,
  AttemptStartedEvent,
  LifecycleEvent,
  LifecycleObserver,
  ObservationOptions,
  OperationQuiescentEvent,
  OperationSettledEvent,
  OperationStartedEvent,
} from './observation.js'
export type { Outcome, OutcomeKind } from './outcome.js'

const systemRandom = Object.freeze({ next: () => Math.random() })

export interface ExecutionOptions
  extends ObservationOptions, Pick<CancellationScopeOptions, 'signal' | 'deadline'> {
  /** Attach to a live context, inheriting its cancellation and deadline. */
  readonly parent?: ExecutionContext | undefined
  readonly attributes?: Attributes | undefined
  readonly runtime?: Partial<ExecutionRuntime> | undefined
  readonly name?: string | undefined
  readonly dependency?: string | undefined
}

const scopes = new WeakMap<ExecutionContext, AttemptScope>()

type Work<T> = (context: AttemptContext) => T

type WorkResult<T> =
  | { kind: 'success'; value: Awaited<T> }
  | { kind: 'pending'; promise: Promise<Awaited<T>> }

// A plain value must close admission before start() returns. Read a foreign
// thenable's method once and invoke it in a promise job, as await would.
function inspectResult<T>(value: T): WorkResult<T>
function inspectResult(value: unknown): WorkResult<unknown> {
  if (value instanceof Promise) return { kind: 'pending', promise: value }
  const then: unknown =
    value !== null && (typeof value === 'object' || typeof value === 'function')
      ? Reflect.get(value, 'then')
      : undefined
  if (typeof then !== 'function') return { kind: 'success', value }
  const promise = Promise.resolve().then(
    () =>
      new Promise((resolve, reject) => {
        Reflect.apply(then, value, [resolve, reject])
      }),
  )
  return { kind: 'pending', promise }
}

function interruption(scope: CancellationScope): Outcome<never> | undefined {
  const cancellation = scope.cancellation
  if (!cancellation) return undefined
  const { source, reason } = cancellation
  return { kind: source === 'deadline' ? 'timeout' : 'cancelled', error: reason }
}

export interface ExecutionHandle<T> {
  readonly operationId: symbol
  cancel(reason?: unknown): void
  readonly outcome: Promise<Outcome<T>>
  /** Number of physical attempts that have yet to finish. */
  readonly outstandingWork: number
  /** Resolves after settlement, outstanding work and scope cleanup. */
  readonly quiescence: Promise<void>
  /** Returns false if the wait expires. Does not cancel work. */
  waitForQuiescence(timeout: Duration): Promise<boolean>
}

export async function executeOutcome<T>(
  work: Work<T>,
  options: ExecutionOptions = {},
): Promise<Outcome<Awaited<T>>> {
  return start(work, options).outcome
}

export function start<T>(
  work: Work<T>,
  options: ExecutionOptions = {},
): ExecutionHandle<Awaited<T>> {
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
    ...(parent && { parentId: parent.operation.id }),
    name: options.name,
    dependency: options.dependency,
    startedAt: runtime.time.monotonicNow(),
  })
  const publisher = createLifecyclePublisher(operation, {
    observers: options.observers,
    wallTimeOnEveryEvent: options.wallTimeOnEveryEvent,
    clock: runtime.time,
  })
  const scope = createCancellationScope({
    parent: parentScope?.cancellation,
    signal: options.signal,
    deadline: options.deadline,
    time: runtime.time,
  })
  let owner: AttemptScope | undefined
  let settled = false
  let outstanding = 0
  const { quiescence, waitForQuiescence, finish } = createQuiescence(runtime.time)

  function checkQuiescence(): void {
    if (!settled || outstanding !== 0) return
    scope.dispose()
    const draining = owner?.drain()
    if (draining) void draining.then(complete)
    else complete()
  }

  function complete(): void {
    finish()
    publisher?.operationQuiescent()
  }

  function runAttempt(): Promise<Outcome<Awaited<T>>> {
    const attempt = Object.freeze({
      id: runtime.generateId(),
      operationId: operation.id,
      number: 1,
      type: 'initial',
      startedAt: runtime.time.monotonicNow(),
    })
    const attemptScope = new AttemptScope(scope, (error) => {
      publisher?.cleanupFailed(attempt)
      reportCleanupFailure(attempt, { options, error })
    })
    owner = attemptScope
    function derive(attributes: Attributes): AttemptContext {
      const branch = Object.freeze({
        ...attemptScope.resources,
        signal: attemptScope.cancellation.signal,
        deadline: scope.deadline,
        operation,
        attempt,
        runtime,
        attributes,
        withAttribute<V>(key: AttributeKey<V>, value: V) {
          return derive(attributes.with(key, value))
        },
      })
      scopes.set(branch, attemptScope)
      return branch
    }
    const context = derive(options.attributes ?? parent?.attributes ?? new Attributes())
    // Only the listener contract is needed with ECMAScript-only declarations.
    const signal: {
      addEventListener(type: 'abort', listener: () => void, options: { once: true }): void
    } = scope.signal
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
    async function captureOutcome(): Promise<Outcome<Awaited<T>>> {
      try {
        const result = inspectResult(work(context))
        if (result.kind === 'success') return result
        return { kind: 'success', value: await result.promise }
      } catch (error) {
        return { kind: 'failure', error }
      } finally {
        attemptScope.close()
      }
    }
    async function invoke(): Promise<Outcome<Awaited<T>>> {
      const before = interruption(scope)
      if (before) return before
      publisher?.attemptStarted(attempt)
      const cancelled = interruption(scope)
      if (cancelled) return cancelled
      outstanding++
      const outcome = await captureOutcome()
      outstanding--
      publisher?.attemptSettled(attempt, { outcome: outcome.kind, late: settled })
      checkQuiescence()
      // Reading cancellation enforces overdue deadlines even before timer delivery.
      return interruption(scope) ?? outcome
    }
    return Promise.race([abort, invoke()])
  }

  async function run(): Promise<Outcome<Awaited<T>>> {
    try {
      publisher?.operationStarted()
      const result = interruption(scope) ?? (await runAttempt())
      settled = true
      publisher?.operationSettled(result.kind)
      return result
    } finally {
      if (!settled) scope.dispose()
      checkQuiescence()
    }
  }
  const handle = Object.freeze({
    operationId: operation.id,
    cancel(reason?: unknown) {
      if (!settled) scope.cancel(reason)
    },
    outcome: run(),
    get outstandingWork() {
      return outstanding + (owner?.outstandingWork ?? 0)
    },
    quiescence,
    waitForQuiescence,
  })
  parentScope?.attach(handle)
  return handle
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
  readonly start: typeof start
  readonly execute: typeof execute
  readonly executeOutcome: typeof executeOutcome
}

export function compose(): Pipeline {
  return Object.freeze({ start, execute, executeOutcome })
}
