import type { AttemptHistory } from './attempts.js'
import type { Attributes } from './attributes.js'
import type {
  Classification,
  ClassifiedOutcome,
  ClassifierDiagnosticHandler,
  ClassifierFailedDiagnostic,
  PartialClassification,
} from './classification.js'
import type { AttemptContext, ExecutionContext } from './context.js'
import type { AttemptInfo } from './identity.js'
import type { Interrupted, Outcome, WorkOutcome } from './outcome.js'

type ResolvedClassification = { -readonly [K in keyof Classification]?: Classification[K] }

export type OutcomeClassifier<T = unknown> = (
  outcome: Outcome<T>,
  context: ExecutionContext,
) => PartialClassification | void

export interface ClassifyOutcomeOptions<T> {
  readonly outcome: Outcome<T>
  readonly context: ExecutionContext
  readonly classifiers?: readonly OutcomeClassifier<T>[] | undefined
  /** Whether underlying work was invoked before producing this outcome. */
  readonly invoked: boolean
  readonly onDiagnostic?: ClassifierDiagnosticHandler | undefined
}

interface DiagnosticOptions {
  readonly context: ExecutionContext
  readonly subject: 'attempt' | 'operation'
  readonly attempt?: AttemptInfo
  readonly onDiagnostic: ClassifierDiagnosticHandler | undefined
}

interface ExecutionClassificationOptions<T> extends Omit<DiagnosticOptions, 'context'> {
  /** Called only to consult classifiers. */
  readonly context: () => ExecutionContext | undefined
  readonly outcome: Outcome<T>
  readonly classifiers: readonly OutcomeClassifier<T>[]
  readonly invoked: boolean
}

interface DefaultOptions<T> {
  readonly outcome: Outcome<T>
  readonly invoked: boolean
  readonly classifiedAsFailure: boolean
}

/**
 * Resolves partial answers and conservative defaults at a logical operation
 * boundary. A timeout or cancellation before any work was invoked had no effect,
 * so its classification is fixed and the classifiers are not consulted.
 */
export function classifyOutcome<T>(options: ClassifyOutcomeOptions<T>): Classification {
  return classifyExecutionOutcome({
    ...options,
    context: () => options.context,
    classifiers: options.classifiers ?? [],
    subject: 'operation',
    onDiagnostic: options.onDiagnostic,
  })
}

/** The fixed answer about an interruption that kept the work from running. */
export function classifyUnrun(outcome: Interrupted): Classification {
  return defaultClassification(outcome, false)
}

interface OperationSources {
  readonly classifiers: readonly OutcomeClassifier[]
  readonly history: AttemptHistory<unknown>
  readonly onDiagnostic: ClassifierDiagnosticHandler | undefined
  /**
   * The operation's context with these attributes, called only to consult classifiers.
   * Only an interruption can end an operation that never began, and its classification is
   * fixed.
   */
  contextWith(attributes: Attributes): ExecutionContext | undefined
}

/** An answer from the classifiers and the circumstances in which they gave it. */
interface Answer {
  readonly outcome: Outcome<unknown>
  readonly attributes: Attributes
  readonly invoked: boolean
  readonly classification: Classification
  readonly result: ClassifiedOutcome<unknown>
}

/** Classifies the outcomes of one logical operation against the history of its attempts. */
export class OperationClassification {
  readonly #sources: OperationSources
  // Only reuse answers issued by this operation. A policy can replay a result
  // from an earlier call, or replace it with a synthetic outcome.
  /** An outcome usually passes from layer to layer, so the latest answer is the one to reuse. */
  #latest: Answer | undefined
  #earlier: WeakMap<Outcome<unknown>, Answer> | undefined

  constructor(sources: OperationSources) {
    this.#sources = sources
  }

  /** Classifies the outcome of an attempt whose work was invoked. */
  ofAttempt(
    outcome: WorkOutcome,
    { context, attributes }: { readonly context: AttemptContext; readonly attributes: Attributes },
  ): ClassifiedOutcome<unknown> {
    const { classifiers, onDiagnostic } = this.#sources
    if (classifiers.length === 0) {
      const result = classifyWork(outcome)
      const { classification } = result
      // The operation has nothing to add, so the answer serves it too.
      this.#latest = { outcome, attributes, invoked: true, classification, result }
      return result
    }
    return withClassification(
      outcome,
      classifyExecutionOutcome({
        outcome,
        context: () => context,
        classifiers,
        invoked: true,
        subject: 'attempt',
        attempt: context.attempt,
        onDiagnostic,
      }),
    )
  }

  /** Classifies an outcome as an answer from the operation, reusing any answer that still holds. */
  ofOperation(outcome: Outcome<unknown>, attributes: Attributes): ClassifiedOutcome<unknown> {
    const { classifiers, history, onDiagnostic } = this.#sources
    const invoked = history.hasInvokedWork
    const previous = this.#answerTo(outcome)
    const reusable =
      previous?.attributes === attributes && previous.invoked === invoked ? previous : undefined
    const answer =
      reusable?.classification ??
      (classifiers.length === 0
        ? defaultClassification(outcome, invoked)
        : classifyExecutionOutcome({
            outcome,
            context: () => this.#sources.contextWith(attributes),
            classifiers,
            invoked,
            subject: 'operation',
            onDiagnostic,
          }))
    // Other attempts can start or settle after the classifiers answered.
    const classification = this.#retainUncertainty(answer)
    if (
      reusable?.result.classification.completionCertainty === classification.completionCertainty
    ) {
      return reusable.result
    }
    const result = withClassification(outcome, classification)
    this.#remember({ outcome, attributes, invoked, classification: answer, result })
    return result
  }

  #answerTo(outcome: Outcome<unknown>): Answer | undefined {
    const latest = this.#latest
    if (latest?.result === outcome || latest?.outcome === outcome) return latest
    return this.#earlier?.get(outcome)
  }

  #remember(answer: Answer): void {
    const previous = this.#latest
    this.#latest = answer
    // Without classifiers, answering again costs less than remembering.
    if (previous === undefined || this.#sources.classifiers.length === 0) return
    this.#earlier ??= new WeakMap()
    this.#earlier.set(previous.outcome, previous)
    this.#earlier.set(previous.result, previous)
  }

  /** An answer about the latest outcome cannot establish that an earlier attempt had no effect. */
  #retainUncertainty(answer: Classification): Classification {
    return answer.completionCertainty === 'not-completed' && this.#sources.history.mayHaveHadEffect
      ? Object.freeze({ ...answer, completionCertainty: 'unknown' })
      : answer
  }
}

export function withClassification(
  outcome: Outcome<unknown>,
  classification: Classification,
): ClassifiedOutcome<unknown> {
  // Copying a known shape is much cheaper than spreading, and most outcomes have one of these.
  if (outcome.kind === 'success' && outcome.policy === undefined)
    return { kind: 'success', value: outcome.value, classification }
  if (outcome.kind === 'failure' && outcome.failureSource === 'application')
    return { kind: 'failure', failureSource: 'application', error: outcome.error, classification }
  return { ...outcome, classification }
}

export type ClassifiedWork = WorkOutcome & { readonly classification: Classification }

/**
 * Classifies the outcome of work that was called, as it is without classifiers. Every operation
 * needs this, so it skips the checks that other outcomes need.
 */
export function classifyWork(outcome: WorkOutcome): ClassifiedWork {
  return outcome.kind === 'success'
    ? { kind: 'success', value: outcome.value, classification: COMPLETED }
    : {
        kind: 'failure',
        failureSource: 'application',
        error: outcome.error,
        classification: FAILED,
      }
}

function classifyExecutionOutcome<T>(options: ExecutionClassificationOptions<T>): Classification {
  const { outcome, invoked } = options
  // A rule for interrupted work would wrongly suggest a possible effect.
  if (!invoked && (outcome.kind === 'timeout' || outcome.kind === 'cancelled')) {
    return classifyUnrun(outcome)
  }
  const resolved = resolveClassifierAnswers(options)
  if (resolved === undefined) return defaultClassification(outcome, invoked)
  const defaults = conservativeDefaults({
    outcome,
    invoked,
    classifiedAsFailure: resolved.failureCategory !== undefined,
  })
  const syntheticSuccess = isSyntheticSuccess(outcome)
  const completionCertainty = syntheticSuccess
    ? defaults.completionCertainty
    : (resolved.completionCertainty ?? defaults.completionCertainty)
  const failureCategory = resolved.failureCategory ?? defaults.failureCategory
  return Object.freeze({
    retryability: resolved.retryability ?? defaults.retryability,
    healthImpact: syntheticSuccess ? 'neutral' : (resolved.healthImpact ?? defaults.healthImpact),
    ...(failureCategory === undefined ? {} : { failureCategory }),
    completionCertainty,
  })
}

/** Whether a policy supplied the value, which says nothing about the work itself. */
function isSyntheticSuccess(outcome: Outcome<unknown>): boolean {
  return outcome.kind === 'success' && outcome.policy !== undefined
}

/** The shared answer about an outcome on which no classifier has an opinion. */
export function defaultClassification(outcome: Outcome<unknown>, invoked: boolean): Classification {
  if (outcome.kind === 'success' && outcome.policy === undefined) return COMPLETED
  if (invoked && outcome.kind === 'failure' && outcome.failureSource === 'application')
    return FAILED
  return Object.freeze(conservativeDefaults({ outcome, invoked, classifiedAsFailure: false }))
}

const COMPLETED: Classification = Object.freeze({
  retryability: 'non-retryable',
  healthImpact: 'healthy',
  completionCertainty: 'completed',
})

const FAILED: Classification = Object.freeze({
  retryability: 'unknown',
  healthImpact: 'unknown',
  failureCategory: 'unknown',
  completionCertainty: 'unknown',
})

function resolveClassifierAnswers<T>(
  options: ExecutionClassificationOptions<T>,
): ResolvedClassification | undefined {
  const { outcome, classifiers } = options
  const context = classifiers.length === 0 ? undefined : options.context()
  if (context === undefined) return undefined
  const resolved: ResolvedClassification = {}
  for (const classifier of classifiers) {
    try {
      const answer = classifier(outcome, context)
      if (!answer) continue
      resolveDimension({ resolved, answer, key: 'retryability' })
      resolveDimension({ resolved, answer, key: 'healthImpact' })
      resolveDimension({ resolved, answer, key: 'failureCategory' })
      resolveDimension({ resolved, answer, key: 'completionCertainty' })
    } catch (error) {
      reportClassifierFailure({ ...options, context }, error)
      break
    }
  }
  return resolved
}

function resolveDimension<K extends keyof Classification>(options: {
  readonly resolved: ResolvedClassification
  readonly answer: PartialClassification
  readonly key: K
}): void {
  const { resolved, answer, key } = options
  const value = answer[key]
  if (resolved[key] === undefined && value !== undefined) resolved[key] = value
}

function reportClassifierFailure(options: DiagnosticOptions, error: unknown): void {
  const { onDiagnostic, context } = options
  if (!onDiagnostic) return
  const diagnostic: ClassifierFailedDiagnostic = Object.freeze({
    type: 'classifier.failed',
    subject: options.subject,
    error,
    operationId: context.operation.id,
    ...(options.attempt ? { attemptId: options.attempt.id } : {}),
  })
  try {
    const returned: unknown = onDiagnostic(diagnostic)
    if (returned !== undefined) void Promise.resolve(returned).catch(() => {})
  } catch {
    // Diagnostics cannot replace the outcome or stop another classification boundary.
  }
}

function conservativeDefaults<T>(options: DefaultOptions<T>): Classification {
  const { outcome, invoked, classifiedAsFailure } = options
  const completionCertainty = invoked ? 'unknown' : 'not-completed'
  switch (outcome.kind) {
    case 'success':
      if (isSyntheticSuccess(outcome)) {
        return {
          retryability: classifiedAsFailure ? 'unknown' : 'non-retryable',
          healthImpact: 'neutral',
          completionCertainty,
        }
      }
      return {
        retryability: classifiedAsFailure ? 'unknown' : 'non-retryable',
        healthImpact: classifiedAsFailure ? 'unknown' : 'healthy',
        completionCertainty: classifiedAsFailure ? 'unknown' : 'completed',
      }
    case 'failure':
      return {
        retryability: outcome.failureSource === 'application' ? 'unknown' : 'non-retryable',
        healthImpact: outcome.failureSource === 'application' ? 'unknown' : 'neutral',
        failureCategory: 'unknown',
        completionCertainty,
      }
    case 'rejected':
      return {
        retryability: 'non-retryable',
        healthImpact: 'neutral',
        failureCategory: 'rejected',
        completionCertainty,
      }
    case 'timeout':
      return {
        retryability: 'unknown',
        healthImpact: invoked ? 'unknown' : 'neutral',
        failureCategory: 'timeout',
        completionCertainty,
      }
    case 'cancelled':
      return {
        retryability: 'non-retryable',
        healthImpact: 'neutral',
        failureCategory: 'cancelled',
        completionCertainty,
      }
  }
}
