import type { ClassifierFailedDiagnostic } from './classification.js'
import type { LifecycleEvent } from './events.js'
import {
  identifyCleanup,
  identifyPolicy,
  type CleanupIdentity,
  type PolicyIdentity,
  type PolicyInfo,
  type ScopeSubject,
} from './identity.js'

export type CleanupDiagnostic = CleanupIdentity & {
  readonly type: 'cleanup.failed'
  readonly operationId: symbol
  readonly error: unknown
}

export type PolicyFailedDiagnostic = PolicyIdentity & {
  readonly type: 'policy.failed'
  readonly operationId: symbol
  readonly error: unknown
}

export interface ObserverFailedDiagnostic {
  readonly type: 'observer.failed'
  readonly operationId: symbol
  readonly eventType: LifecycleEvent['type']
  readonly error: unknown
}

export type PolicyEventFailedDiagnostic = PolicyIdentity & {
  readonly type: 'policy.event.failed'
  readonly operationId: symbol
  readonly eventType: string
  readonly error: unknown
}

export type ExecutionDiagnostic =
  | CleanupDiagnostic
  | ClassifierFailedDiagnostic
  | ObserverFailedDiagnostic
  | PolicyEventFailedDiagnostic
  | PolicyFailedDiagnostic
export type ExecutionDiagnosticHandler = (diagnostic: ExecutionDiagnostic) => void

export interface DiagnosticOptions {
  /** Receives instrumentation failures without changing the execution outcome. */
  readonly onDiagnostic?: ExecutionDiagnosticHandler | undefined
}

interface DiagnosticReport {
  readonly options: DiagnosticOptions
  readonly error: unknown
  readonly operationId: symbol
}

export function reportPolicyFailure(
  policy: PolicyInfo,
  { options, error, operationId }: DiagnosticReport,
): void {
  safely(() =>
    options.onDiagnostic?.({
      type: 'policy.failed',
      operationId,
      ...identifyPolicy(policy),
      error,
    }),
  )
}

export function reportCleanupFailure(
  subject: ScopeSubject,
  { options, error, operationId }: DiagnosticReport,
): void {
  safely(() =>
    options.onDiagnostic?.({
      type: 'cleanup.failed',
      operationId,
      ...identifyCleanup(subject),
      error,
    }),
  )
}

export function reportObserverFailure(
  eventType: LifecycleEvent['type'],
  { options, error, operationId }: DiagnosticReport,
): void {
  safely(() =>
    options.onDiagnostic?.({
      type: 'observer.failed',
      operationId,
      eventType,
      error,
    }),
  )
}

export function reportPolicyEventFailure(
  { policy, eventType }: { readonly policy: PolicyInfo; readonly eventType: string },
  { options, error, operationId }: DiagnosticReport,
): void {
  safely(() =>
    options.onDiagnostic?.({
      type: 'policy.event.failed',
      operationId,
      ...identifyPolicy(policy),
      eventType,
      error,
    }),
  )
}

function safely(callback: () => void): void {
  try {
    const returned: unknown = callback()
    if (returned !== undefined) void absorbRejection(returned)
  } catch {
    // An observer cannot affect execution or the other observers.
  }
}

/** Prevents an asynchronous observer's rejection from reaching the host as unhandled. */
export async function absorbRejection(
  returned: unknown,
  onFailure: (error: unknown) => void = () => {},
): Promise<void> {
  try {
    await returned
  } catch (error) {
    // Delivery is synchronous, so nothing waits for this result.
    onFailure(error)
  }
}
