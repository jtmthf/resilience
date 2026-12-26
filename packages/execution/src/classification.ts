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
