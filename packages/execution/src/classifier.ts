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
import type { OperationContexts } from './operation-scopes.js'
import type { AttemptOutcome, Interrupted, Outcome } from './outcome.js'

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
  /**
   * Called only to consult classifiers. Absent if the operation never
   * began. Only an interruption can end it then, and its classification is fixed.
   */
  readonly context: (() => ExecutionContext) | undefined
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
  return Object.freeze(
    conservativeDefaults({ outcome, invoked: false, classifiedAsFailure: false }),
  )
}

interface OperationSources {
  readonly classifiers: readonly OutcomeClassifier[]
  readonly history: AttemptHistory<unknown>
  readonly onDiagnostic: ClassifierDiagnosticHandler | undefined
}

/** The branch of an operation that an outcome answers. */
interface OperationBranch {
  readonly attributes: Attributes
  /** Absent if the operation never began. */
  readonly contextWith: OperationContexts | undefined
}

/** An answer from the classifiers and the circumstances in which they gave it. */
interface Answer {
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
  readonly #answers = new WeakMap<Outcome<unknown>, Answer>()

  constructor(sources: OperationSources) {
    this.#sources = sources
  }

  /** Classifies the outcome of an attempt whose work was invoked. */
  ofAttempt(outcome: AttemptOutcome<unknown>, context: AttemptContext): Classification {
    const { classifiers, onDiagnostic } = this.#sources
    return classifyExecutionOutcome({
      outcome,
      context: () => context,
      classifiers,
      invoked: true,
      subject: 'attempt',
      attempt: context.attempt,
      onDiagnostic,
    })
  }

  /** Classifies an outcome as an answer from the operation, reusing any answer that still holds. */
  ofOperation(
    outcome: Outcome<unknown>,
    { attributes, contextWith }: OperationBranch,
  ): ClassifiedOutcome<unknown> {
    const { classifiers, history, onDiagnostic } = this.#sources
    const invoked = history.hasInvokedWork
    const previous = this.#answers.get(outcome)
    const reusable =
      previous?.attributes === attributes && previous.invoked === invoked ? previous : undefined
    const answer =
      reusable?.classification ??
      classifyExecutionOutcome({
        outcome,
        context: contextWith && ((): ExecutionContext => contextWith(attributes)),
        classifiers,
        invoked,
        subject: 'operation',
        onDiagnostic,
      })
    // Other attempts can start or settle after the classifiers answered.
    const classification = this.#retainUncertainty(answer)
    if (
      reusable?.result.classification.completionCertainty === classification.completionCertainty
    ) {
      return reusable.result
    }
    const result = Object.freeze({ ...outcome, classification })
    const entry = { attributes, invoked, classification: answer, result }
    this.#answers.set(outcome, entry)
    this.#answers.set(result, entry)
    return result
  }

  /** An answer about the latest outcome cannot establish that an earlier attempt had no effect. */
  #retainUncertainty(answer: Classification): Classification {
    return answer.completionCertainty === 'not-completed' && this.#sources.history.mayHaveHadEffect
      ? Object.freeze({ ...answer, completionCertainty: 'unknown' })
      : answer
  }
}

function classifyExecutionOutcome<T>(options: ExecutionClassificationOptions<T>): Classification {
  const { outcome, invoked } = options
  // A rule for interrupted work would wrongly suggest a possible effect.
  if (!invoked && (outcome.kind === 'timeout' || outcome.kind === 'cancelled')) {
    return classifyUnrun(outcome)
  }
  const resolved = resolveClassifierAnswers(options)
  const defaults = conservativeDefaults({
    outcome,
    invoked,
    classifiedAsFailure: resolved.failureCategory !== undefined,
  })
  const syntheticSuccess = outcome.kind === 'success' && outcome.policy !== undefined
  const unconfirmedCompletion = invoked ? 'unknown' : 'not-completed'
  const completionCertainty = syntheticSuccess
    ? unconfirmedCompletion
    : (resolved.completionCertainty ?? defaults.completionCertainty)
  const failureCategory = resolved.failureCategory ?? defaults.failureCategory
  return Object.freeze({
    retryability: resolved.retryability ?? defaults.retryability,
    healthImpact: syntheticSuccess ? 'neutral' : (resolved.healthImpact ?? defaults.healthImpact),
    ...(failureCategory === undefined ? {} : { failureCategory }),
    completionCertainty,
  })
}

function resolveClassifierAnswers<T>(
  options: ExecutionClassificationOptions<T>,
): ResolvedClassification {
  const { outcome, classifiers } = options
  const resolved: ResolvedClassification = {}
  if (options.context && classifiers.length !== 0) {
    const context = options.context()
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
