import {
  CancellationError,
  createCancellationScope,
  type CancellationScope,
  type CancellationScopeOptions,
} from '@resilience/cancellation'
import type { Duration } from '@resilience/time'
import { systemTimeSource } from '@resilience/time/system'
import { Attributes } from './attributes.js'
import {
  createContext,
  scopeOf,
  type AttemptContext,
  type ExecutionContext,
  type ExecutionRuntime,
  type PolicyInfo,
} from './context.js'
import { ContinuationClosedError, UnsafeRepetitionError } from './errors.js'
import { createLifecyclePublisher, type ObservationOptions } from './observation.js'
import { failure, rejected, success, type AttemptOutcome, type Outcome } from './outcome.js'
import type { ContinuationOverrides, Policy } from './policy.js'
import { createQuiescence } from './quiescence.js'
import { OperationStorage } from './storage.js'

export { Attributes, AttributeKey } from './attributes.js'
export type {
  AttemptContext,
  AttemptInfo,
  ExecutionContext,
  ExecutionRuntime,
  OperationInfo,
  PolicyContext,
  PolicyInfo,
} from './context.js'
export type {
  AttemptSettledEvent,
  AttemptStartedEvent,
  LifecycleEvent,
  LifecycleObserver,
  ObservationOptions,
  OperationSettledEvent,
  OperationStartedEvent,
} from './observation.js'
export { ContinuationClosedError, RejectionError, UnsafeRepetitionError } from './errors.js'
export { failure, rejected, success } from './outcome.js'
export type { AttemptOutcome, Outcome, OutcomeKind } from './outcome.js'
export { definePolicy } from './policy.js'
export type { Continuation, ContinuationOverrides, Policy } from './policy.js'
export { StorageKey } from './storage.js'
export type { OperationStorage } from './storage.js'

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

type Work<T> = (context: AttemptContext) => T

interface Execution<T> {
  readonly policies: readonly Policy[]
  readonly work: Work<T>
  readonly options: ExecutionOptions
}

interface LayerInput {
  readonly attributes: Attributes
  /** Whether every enclosing policy invocation is still running. */
  readonly isOpen: () => boolean
}

/** The policies and work downstream of one position in a pipeline. */
type Layer<T> = (input: LayerInput) => Promise<Outcome<T>>

function interruption(scope: CancellationScope): AttemptOutcome<never> | undefined {
  const cancellation = scope.cancellation
  if (!cancellation) return undefined
  const { source, reason } = cancellation
  return { kind: source === 'deadline' ? 'timeout' : 'cancelled', error: reason }
}

/** Resolves once the scope is cancelled, however long its work continues. */
function untilInterrupted(scope: CancellationScope): Promise<Outcome<never>> {
  // Only the listener contract is needed with ECMAScript-only declarations.
  const signal: {
    addEventListener(type: 'abort', listener: () => void, options: { once: true }): void
  } = scope.signal
  return new Promise((resolve) => {
    signal.addEventListener(
      'abort',
      () => {
        const outcome = interruption(scope)
        if (outcome) resolve(outcome)
      },
      { once: true },
    )
  })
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

function launch<T>({ policies, work, options }: Execution<T>): ExecutionHandle<Awaited<T>> {
  const { parent } = options
  const parentScope = parent && scopeOf(parent)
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
  const publisher = createLifecyclePublisher(operation, { ...options, clock: runtime.time })

  let settled = false
  let outstanding = 0
  const { quiescence, waitForQuiescence, finish } = createQuiescence(runtime.time)

  function checkQuiescence(): void {
    if (!settled || outstanding !== 0) return
    scope.dispose()
    finish()
    publisher?.operationQuiescent()
  }

  const storage = new OperationStorage()
  let invoked = false
  async function invokeWork({ attributes }: LayerInput): Promise<Outcome<Awaited<T>>> {
    // Without declared semantics, no repetition can be shown to be safe.
    if (invoked) return rejected(new UnsafeRepetitionError())
    invoked = true
    const attempt = Object.freeze({
      id: runtime.generateId(),
      operationId: operation.id,
      number: 1,
      type: 'initial',
      startedAt: runtime.time.monotonicNow(),
    })
    const before = interruption(scope)
    if (before) return before
    publisher?.attemptStarted(attempt)
    const context = createContext({ fields: { operation, attempt, runtime }, scope }, attributes)
    const cancelled = interruption(scope)
    if (cancelled) return cancelled
    outstanding++
    const outcome = await captureOutcome(work, context)
    outstanding--
    publisher?.attemptSettled(attempt, { outcome: outcome.kind, late: settled })
    checkQuiescence()
    // Reading cancellation enforces overdue deadlines even before timer delivery.
    return interruption(scope) ?? outcome
  }

  function wrapLayer(downstream: Layer<Awaited<T>>, policy: Policy): Layer<Awaited<T>> {
    return async ({ attributes, isOpen }) => {
      const info = Object.freeze({
        id: runtime.generateId(),
        name: policy.name,
        instance: policy.instance,
      })
      let returned = false
      const isStillOpen = (): boolean => !returned && isOpen()
      const received = new Set<Outcome<Awaited<T>>>()
      async function next(overrides?: ContinuationOverrides): Promise<Outcome<Awaited<T>>> {
        const outcome = isStillOpen()
          ? (interruption(scope) ??
            (await downstream({
              attributes: overrides?.attributes ?? attributes,
              isOpen: isStillOpen,
            })))
          : rejected(new ContinuationClosedError())
        received.add(outcome)
        return outcome
      }
      const fields = { operation, policy: info, runtime, storage }
      const context = createContext({ fields, scope }, attributes)
      try {
        const outcome = await policy.wrap(context, next)
        // An outcome retained from another invocation did not come from downstream.
        return received.has(outcome) ? outcome : attribute(outcome, info)
      } catch (error) {
        return { ...failure(error), policy: info }
      } finally {
        returned = true
      }
    }
  }

  async function runPipeline(): Promise<Outcome<Awaited<T>>> {
    const pipeline = policies.reduceRight(wrapLayer, invokeWork)
    const outcome = await pipeline({
      attributes: options.attributes ?? parent?.attributes ?? new Attributes(),
      isOpen: () => true,
    })
    // A policy's own answer cannot beat an expired deadline either.
    return interruption(scope) ?? outcome
  }

  async function settle(): Promise<Outcome<Awaited<T>>> {
    try {
      publisher?.operationStarted()
      const outcome =
        interruption(scope) ?? (await Promise.race([untilInterrupted(scope), runPipeline()]))
      settled = true
      // A policy can answer while work it started is still running.
      if (outstanding !== 0) {
        scope.cancel(new CancellationError('The operation settled before this work finished'))
      }
      publisher?.operationSettled(outcome.kind)
      return outcome
    } finally {
      if (!settled) scope.dispose()
      checkQuiescence()
    }
  }

  return Object.freeze({
    operationId: operation.id,
    cancel(reason?: unknown) {
      if (!settled) scope.cancel(reason)
    },
    outcome: settle(),
    get outstandingWork() {
      return outstanding
    },
    quiescence,
    waitForQuiescence,
  })
}

async function captureOutcome<T>(
  work: Work<T>,
  context: AttemptContext,
): Promise<AttemptOutcome<Awaited<T>>> {
  try {
    return success(await work(context))
  } catch (error) {
    return failure(error)
  }
}

/** Records the policy that supplied an outcome. Throws if an untyped policy supplied none. */
function attribute<T>(outcome: Outcome<T>, policy: PolicyInfo): Outcome<T> {
  return outcome.kind === 'success' ? { ...success(outcome.value), policy } : { ...outcome, policy }
}

function unwrap<T>(outcome: Outcome<T>): T {
  if (outcome.kind !== 'success') throw outcome.error
  return outcome.value
}

export function start<T>(
  work: Work<T>,
  options: ExecutionOptions = {},
): ExecutionHandle<Awaited<T>> {
  return compose().start(work, options)
}

export function executeOutcome<T>(
  work: Work<T>,
  options: ExecutionOptions = {},
): Promise<Outcome<Awaited<T>>> {
  return compose().executeOutcome(work, options)
}

export function execute<T>(work: Work<T>, options: ExecutionOptions = {}): Promise<Awaited<T>> {
  return compose().execute(work, options)
}

export interface Pipeline {
  /** Every policy, including those from nested pipelines, outermost first. */
  readonly policies: readonly Policy[]
  readonly start: typeof start
  readonly execute: typeof execute
  readonly executeOutcome: typeof executeOutcome
}

/**
 * Nests policies around work in the order given, outermost first. A pipeline
 * among the layers contributes its policies in place.
 */
export function compose(...layers: readonly (Policy | Pipeline)[]): Pipeline {
  const policies = Object.freeze(
    layers.flatMap((layer) => ('wrap' in layer ? [layer] : layer.policies)),
  )
  return Object.freeze({
    policies,
    start<T>(work: Work<T>, options: ExecutionOptions = {}) {
      return launch({ policies, work, options })
    },
    async executeOutcome<T>(
      work: Work<T>,
      options: ExecutionOptions = {},
    ): Promise<Outcome<Awaited<T>>> {
      return launch({ policies, work, options }).outcome
    },
    async execute<T>(work: Work<T>, options: ExecutionOptions = {}): Promise<Awaited<T>> {
      return unwrap(await launch({ policies, work, options }).outcome)
    },
  })
}
