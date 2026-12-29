import {
  ResourcePool,
  type CreateContext,
  type ResourcePoolDiagnostic,
  type WaitOptions,
} from '@resiliencejs/sync'

export interface Session {
  readonly charge: (cents: number) => Promise<string>
  /** Normal close; can fail while leaving the socket open. */
  readonly close: () => Promise<void>
  /** Independent teardown that does not go through the pool's destroy callback. */
  readonly terminate: () => Promise<void>
  readonly broken: boolean
}

export interface PaymentSessionsOptions {
  readonly maxSessions: number
  readonly onDiagnostic?: (diagnostic: ResourcePoolDiagnostic<Session>) => void
}

/** Takes payments over pooled sessions and reconciles sessions that fail to close. */
export class PaymentSessions {
  readonly #sessions: ResourcePool<Session>

  constructor(
    connect: (context: CreateContext) => Promise<Session>,
    { maxSessions, onDiagnostic }: PaymentSessionsOptions,
  ) {
    this.#sessions = new ResourcePool({
      max: maxSessions,
      create: connect,
      destroy: (session) => session.close(),
      onDiagnostic,
    })
  }

  /** A rejected charge keeps its session unless it broke it. Cleanup never changes the outcome. */
  charge(cents: number, options?: WaitOptions): Promise<string> {
    return this.#sessions.use(async (session, lease) => {
      try {
        return await session.charge(cents)
      } finally {
        if (session.broken) lease.invalidate()
      }
    }, options)
  }

  get quarantined(): number {
    return this.#sessions.quarantined
  }

  get usableCapacity(): number {
    return this.#sessions.usableCapacity
  }

  /**
   * Closes failed sessions independently first, then confirms each slot to the pool once.
   * Returns how many slots this call restored.
   */
  async reconcileQuarantined(): Promise<number> {
    let restored = 0
    for (const failure of this.#sessions.destructionFailures) {
      await failure.value.terminate()
      if (this.#sessions.reconcile(failure)) restored++
    }
    return restored
  }

  /**
   * Rejects new charges immediately and drains borrowed sessions once they finish. An interruption
   * in `options` ends only this caller's wait, leaving cleanup running.
   */
  shutdown(options?: WaitOptions): Promise<void> {
    return this.#sessions.close(options)
  }
}

/** Borrows one session from a short-lived pool and drains the pool before returning. */
export async function chargeOnce(
  connect: (context: CreateContext) => Promise<Session>,
  cents: number,
): Promise<string> {
  await using pool = new ResourcePool({
    max: 1,
    create: connect,
    destroy: (session) => session.close(),
  })
  return await pool.use((session) => session.charge(cents))
}
