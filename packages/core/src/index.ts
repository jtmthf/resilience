// Each export is a public commitment. ADR 0015 sets what belongs here.
export { CancellationError, DeadlineExceededError, ResilienceError } from '@resilience/cancellation'
export {
  AttributeKey,
  Attributes,
  compose,
  definePolicy,
  defineTransform,
  execute,
  executeOutcome,
  failure,
  rejected,
  RejectionError,
  start,
  success,
  UnsafeRepetitionError,
} from '@resilience/execution'
export type {
  AttemptContext,
  Classification,
  ClassifiedOutcome,
  Continuation,
  ExecutionContext,
  ExecutionDiagnostic,
  ExecutionDiagnosticHandler,
  ExecutionHandle,
  ExecutionOptions,
  ExecutionRuntime,
  LifecycleEvent,
  LifecycleObserver,
  OperationSemantics,
  Outcome,
  OutcomeClassifier,
  Pipeline,
  Policy,
  PolicyContext,
  TransformPipeline,
  TransformPolicy,
} from '@resilience/execution'
export {
  createSchedule,
  decorrelated,
  decorrelatedJitter,
  equalJitter,
  exponential,
  fibonacci,
  fixed,
  fullJitter,
  immediate,
  linear,
  proportionalJitter,
} from '@resilience/schedule'
export type {
  Jitter,
  RandomSource,
  Schedule,
  ScheduleContext,
  ScheduleDecision,
  ScheduleDriver,
  ScheduleEnvironment,
} from '@resilience/schedule'
export { Deadline, Duration, MonotonicInstant, WallClockInstant } from '@resilience/time'
export type { Clock, DurationUnit, TimeSource } from '@resilience/time'
