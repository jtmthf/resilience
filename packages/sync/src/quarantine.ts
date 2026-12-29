/**
 * A resource whose destruction failed and might still exist, and the reason it failed. Its identity
 * distinguishes two failures even when they share a reason. Pass it to `ResourcePool.reconcile` once
 * the resource has been destroyed independently.
 */
export interface DestructionFailure<T> {
  readonly error: unknown
  readonly value: T
}

/** A failed destruction reported to `onDiagnostic`. */
export interface DestructionFailedDiagnostic<T> {
  readonly type: 'destruction.failed'
  readonly failure: DestructionFailure<T>
}

/**
 * A factory failure that no borrower received, reported to `onDiagnostic`. While the pool is open,
 * the failure that `warmup` rejects with is not reported too.
 */
export interface CreateFailedDiagnostic {
  readonly type: 'create.failed'
  readonly error: unknown
}

export type ResourcePoolDiagnostic<T> = DestructionFailedDiagnostic<T> | CreateFailedDiagnostic

/** Slots withheld by failed destructions, in failure order. Never runs callbacks. */
export class Quarantine<T> {
  readonly #entries = new Set<DestructionFailure<T>>()

  get count(): number {
    return this.#entries.size
  }

  get records(): readonly DestructionFailure<T>[] {
    return [...this.#entries]
  }

  make(error: unknown, value: T): DestructionFailure<T> {
    return Object.freeze({ error, value })
  }

  add(failure: DestructionFailure<T>): void {
    this.#entries.add(failure)
  }

  /** Removes the failure from quarantine at most once. */
  remove(failure: DestructionFailure<T>): boolean {
    return this.#entries.delete(failure)
  }

  clear(): void {
    this.#entries.clear()
  }
}

/** Delivers a lifecycle diagnostic without letting its handler affect pool behavior. */
export function emitDiagnostic<T>(
  handler: ((diagnostic: ResourcePoolDiagnostic<T>) => void) | undefined,
  diagnostic: ResourcePoolDiagnostic<T>,
): void {
  if (!handler) return
  try {
    const returned: unknown = handler(Object.freeze(diagnostic))
    if (returned !== undefined) void Promise.resolve(returned).catch(() => {})
  } catch {
    // A diagnostic handler cannot change pool behavior or another failure's report.
  }
}
