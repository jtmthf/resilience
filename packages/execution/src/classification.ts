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

export type ExecutionDiagnostic = ClassifierFailedDiagnostic
export type ExecutionDiagnosticHandler = (diagnostic: ExecutionDiagnostic) => void

interface DiagnosticOptions {
  readonly context: ExecutionContext
  readonly subject: 'attempt' | 'operation'
  readonly attempt?: AttemptInfo
  readonly onDiagnostic: ExecutionDiagnosticHandler | undefined
}

interface ClassificationOptions<T> extends DiagnosticOptions {
  readonly outcome: Outcome<T>
  readonly classifiers: readonly OutcomeClassifier<T>[]
  readonly invoked: boolean
}

interface DefaultOptions<T> {
  readonly outcome: Outcome<T>
  readonly invoked: boolean
  readonly classifiedAsFailure: boolean
}

export function classifyOutcome<T>(options: ClassificationOptions<T>): Classification {
  const { outcome, context, classifiers, invoked } = options
  const resolved: ResolvedClassification = {}
  for (const classifier of classifiers) {
    try {
      const answer = classifier(outcome, context)
      if (!answer) continue
      if (resolved.retryability === undefined && answer.retryability !== undefined) {
        resolved.retryability = answer.retryability
      }
      if (resolved.healthImpact === undefined && answer.healthImpact !== undefined) {
        resolved.healthImpact = answer.healthImpact
      }
      if (resolved.failureCategory === undefined && answer.failureCategory !== undefined) {
        resolved.failureCategory = answer.failureCategory
      }
      if (resolved.completionCertainty === undefined && answer.completionCertainty !== undefined) {
        resolved.completionCertainty = answer.completionCertainty
      }
    } catch (error) {
      reportClassifierFailure(options, error)
      break
    }
  }
  const defaults = conservativeDefaults({
    outcome,
    invoked,
    classifiedAsFailure: resolved.failureCategory !== undefined,
  })
  return Object.freeze({
    retryability: resolved.retryability ?? defaults.retryability,
    healthImpact: resolved.healthImpact ?? defaults.healthImpact,
    ...((resolved.failureCategory ?? defaults.failureCategory) === undefined
      ? {}
      : { failureCategory: resolved.failureCategory ?? defaults.failureCategory }),
    completionCertainty: resolved.completionCertainty ?? defaults.completionCertainty,
  })
}

function reportClassifierFailure(options: DiagnosticOptions, error: unknown): void {
  const { onDiagnostic } = options
  if (!onDiagnostic) return
  const diagnostic: ExecutionDiagnostic = Object.freeze({
    type: 'classifier.failed',
    subject: options.subject,
    error,
    operationId: options.context.operation.id,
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
        retryability: 'unknown',
        healthImpact: 'unknown',
        failureCategory: 'unknown',
        completionCertainty,
      }
    case 'timeout':
      return {
        retryability: 'unknown',
        healthImpact: 'unknown',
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
