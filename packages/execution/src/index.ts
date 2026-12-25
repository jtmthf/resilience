import { systemTimeSource } from '@resilience/time/system'
import { Attributes } from './attributes.js'
import {
  bindAttributes,
  type AttemptContext,
  type ExecutionRuntime,
  type PolicyInfo,
} from './context.js'
import { ContinuationClosedError, UnsafeRepetitionError } from './errors.js'
import { createLifecyclePublisher, type ObservationOptions } from './observation.js'
import { failure, rejected, success, type AttemptOutcome, type Outcome } from './outcome.js'
import type { ContinuationOverrides, Policy } from './policy.js'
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

export interface ExecutionOptions extends ObservationOptions {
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

async function run<T>({ policies, work, options }: Execution<T>): Promise<Outcome<Awaited<T>>> {
  const services = options.runtime
  const runtime: ExecutionRuntime = Object.freeze({
    time: services?.time ?? systemTimeSource,
    random: services?.random ?? systemRandom,
    generateId: services?.generateId?.bind(services) ?? Symbol,
  })
  const operation = Object.freeze({
    id: runtime.generateId(),
    name: options.name,
    dependency: options.dependency,
    startedAt: runtime.time.monotonicNow(),
  })
  const publisher = createLifecyclePublisher(operation, { ...options, clock: runtime.time })
  publisher?.operationStarted()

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
    publisher?.attemptStarted(attempt)
    const context = bindAttributes({ operation, attempt, runtime }, attributes)
    let outcome: AttemptOutcome<Awaited<T>>
    try {
      outcome = success(await work(context))
    } catch (error) {
      outcome = failure(error)
    }
    publisher?.attemptSettled(attempt, outcome.kind)
    return outcome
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
          ? await downstream({
              attributes: overrides?.attributes ?? attributes,
              isOpen: isStillOpen,
            })
          : rejected(new ContinuationClosedError())
        received.add(outcome)
        return outcome
      }
      const context = bindAttributes({ operation, policy: info, runtime, storage }, attributes)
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

  const pipeline = policies.reduceRight(wrapLayer, invokeWork)
  const outcome = await pipeline({
    attributes: options.attributes ?? new Attributes(),
    isOpen: () => true,
  })
  publisher?.operationSettled(outcome.kind)
  return outcome
}

/** Records the policy that supplied an outcome. Throws if an untyped policy supplied none. */
function attribute<T>(outcome: Outcome<T>, policy: PolicyInfo): Outcome<T> {
  return outcome.kind === 'success' ? { ...success(outcome.value), policy } : { ...outcome, policy }
}

function unwrap<T>(outcome: Outcome<T>): T {
  if (outcome.kind !== 'success') throw outcome.error
  return outcome.value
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
    executeOutcome<T>(work: Work<T>, options: ExecutionOptions = {}) {
      return run({ policies, work, options })
    },
    async execute<T>(work: Work<T>, options: ExecutionOptions = {}): Promise<Awaited<T>> {
      return unwrap(await run({ policies, work, options }))
    },
  })
}
