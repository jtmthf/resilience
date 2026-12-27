export { Attributes, AttributeKey } from './attributes.js'
export type {
  Classification,
  ClassifiedOutcome,
  ClassifierDiagnosticHandler,
  ClassifierFailedDiagnostic,
  CompletionCertainty,
  FailureCategory,
  HealthImpact,
  PartialClassification,
  Retryability,
} from './classification.js'
export { isInterrupted, signalIfInterruptible } from './context-view.js'
export { classifyOutcome } from './classifier.js'
export type { ClassifyOutcomeOptions, OutcomeClassifier } from './classifier.js'
export { compose, execute, executeOutcome, start } from './compose.js'
export type {
  Composable,
  ComposedPipeline,
  ExplicitPipeline,
  Pipeline,
  TransformPipeline,
} from './compose.js'
export type {
  AttemptContext,
  ExecutionContext,
  ExecutionRuntime,
  PolicyContext,
} from './context.js'
export type { ExecutionHandle } from './handle.js'
export type {
  AttemptInfo,
  AttemptType,
  OperationInfo,
  PolicyIdentity,
  PolicyInfo,
} from './identity.js'
export type { ExecutionResources } from './resources.js'
export type { ExecutionOptions } from './launch.js'
export type {
  CleanupDiagnostic,
  ExecutionDiagnostic,
  ExecutionDiagnosticHandler,
  PolicyFailedDiagnostic,
  ObserverFailedDiagnostic,
  PolicyEventFailedDiagnostic,
} from './diagnostics.js'
export type {
  CleanupFailedEvent,
  OperationQuiescentEvent,
  AttemptSettledEvent,
  AttemptStartedEvent,
  PolicyEnteredEvent,
  PolicyExitedEvent,
  PolicyEvent,
  PolicyEventType,
  LifecycleEvent,
  LifecycleObserver,
  ObservedAttribute,
  ObservedAttributeKey,
  Settlement,
  SettlementError,
  SettlementSummary,
  OperationSettledEvent,
  OperationStartedEvent,
  RepetitionDeniedEvent,
  ScopeCancelledEvent,
} from './events.js'
export type { ObservationOptions, SettlementProjectionOptions } from './observation.js'
export { UnsafeRepetitionError } from './errors.js'
export { ContinuationClosedError, RejectionError } from './rejection.js'
export { failure, rejected, success } from './outcome.js'
export type { AttemptOutcome, FailureSource, Outcome, OutcomeKind } from './outcome.js'
export { definePolicy, defineReaction, defineTransform } from './policy.js'
export type {
  Continuation,
  ContinuationEligibility,
  ContinuationOverrides,
  Policy,
  Reaction,
  ReactionCall,
  Repetition,
  ShouldRepeatOptions,
  TransformPolicy,
  WaitLimits,
} from './policy.js'
export { checkRepetition } from './repetition.js'
export type {
  AttemptEvidence,
  CheckRepetitionOptions,
  RepetitionDenialReason,
  RepetitionEligibility,
} from './repetition.js'
export { operation, type Operation } from './operation.js'
export {
  idempotent,
  keyedIdempotent,
  nonIdempotent,
  readOnly,
  type OperationSemantics,
} from './semantics.js'
export { StorageKey } from './storage.js'
export type { OperationStorage } from './storage.js'
