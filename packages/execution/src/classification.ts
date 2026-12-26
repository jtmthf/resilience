import type { AttemptInfo, ExecutionContext } from './context.js'
import type { Outcome } from './outcome.js'

export type Retryability = 'retryable' | 'non-retryable' | 'unknown'
export type HealthImpact = 'healthy' | 'unhealthy' | 'neutral' | 'unknown'
export type FailureCategory =
  | 'transient'
  | 'permanent'
  | 'overload'
  | 'timeout'
  | 'cancelled'
  | 'rejected'
  | 'unknown'
  | (string & Record<never, never>)
export type CompletionCertainty = 'completed' | 'not-completed' | 'unknown'

export interface Classification {
  readonly retryability: Retryability
  readonly healthImpact: HealthImpact
  readonly failureCategory?: FailureCategory
  readonly completionCertainty: CompletionCertainty
}

export type PartialClassification = Partial<Classification>
type ResolvedClassification = { -readonly [K in keyof Classification]?: Classification[K] }

export type OutcomeClassifier<T = unknown> = (
  outcome: Outcome<T>,
  context: ExecutionContext,
) => PartialClassification | void

export type ClassifiedOutcome<T> = Outcome<T> & {
  readonly classification: Classification
}

export interface ClassifierFailedDiagnostic {
  readonly type: 'classifier.failed'
  readonly subject: 'attempt' | 'operation'
  readonly error: unknown
  readonly operationId: symbol
  readonly attemptId?: symbol
}

export type ClassifierDiagnosticHandler = (diagnostic: ClassifierFailedDiagnostic) => void

export interface ClassifyOutcomeOptions<T> {
  readonly outcome: Outcome<T>
  readonly context: ExecutionContext
  readonly classifiers?: readonly OutcomeClassifier<T>[] | undefined
  /** Whether underlying work was invoked before producing this outcome. */
  readonly invoked: boolean
  readonly onDiagnostic?: ClassifierDiagnosticHandler | undefined
}

interface DiagnosticOptions {
  readonly context: ExecutionContext | undefined
  readonly subject: 'attempt' | 'operation'
  readonly attempt?: AttemptInfo
  readonly onDiagnostic: ClassifierDiagnosticHandler | undefined
}

interface ExecutionClassificationOptions<T> extends DiagnosticOptions {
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
    classifiers: options.classifiers ?? [],
    subject: 'operation',
    onDiagnostic: options.onDiagnostic,
  })
}

export function classifyExecutionOutcome<T>(
  options: ExecutionClassificationOptions<T>,
): Classification {
  const { outcome, context, classifiers, invoked } = options
  const resolved: ResolvedClassification = {}
  // A rule for interrupted work would wrongly suggest a possible effect.
  const neverRan = !invoked && (outcome.kind === 'timeout' || outcome.kind === 'cancelled')
  if (!neverRan && context !== undefined) {
    for (const classifier of classifiers) {
      try {
        const answer = classifier(outcome, context)
        if (!answer) continue
        resolveDimension({ resolved, answer, key: 'retryability' })
        resolveDimension({ resolved, answer, key: 'healthImpact' })
        resolveDimension({ resolved, answer, key: 'failureCategory' })
        resolveDimension({ resolved, answer, key: 'completionCertainty' })
      } catch (error) {
        reportClassifierFailure(options, error)
        break
      }
    }
  }
  const defaults = conservativeDefaults({
    outcome,
    invoked,
    classifiedAsFailure: resolved.failureCategory !== undefined,
  })
  const syntheticSuccess = outcome.kind === 'success' && outcome.policy !== undefined
  return Object.freeze({
    retryability: resolved.retryability ?? defaults.retryability,
    healthImpact: syntheticSuccess ? 'neutral' : (resolved.healthImpact ?? defaults.healthImpact),
    ...((resolved.failureCategory ?? defaults.failureCategory) === undefined
      ? {}
      : { failureCategory: resolved.failureCategory ?? defaults.failureCategory }),
    completionCertainty: syntheticSuccess
      ? invoked
        ? 'unknown'
        : 'not-completed'
      : (resolved.completionCertainty ?? defaults.completionCertainty),
  })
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
  if (!onDiagnostic || !context) return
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
        retryability: outcome.policy === undefined ? 'unknown' : 'non-retryable',
        healthImpact: outcome.policy === undefined ? 'unknown' : 'neutral',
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
