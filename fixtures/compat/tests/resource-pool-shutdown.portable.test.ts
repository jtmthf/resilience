import { expect, it } from '@fixture/test-runner'
import { ClosedError, type ResourcePoolDiagnostic } from '@resiliencejs/sync'
import { chargeOnce, PaymentSessions, type Session } from './resource-pool-shutdown-example.ts'

function connector(failCloseIds: ReadonlySet<number> = new Set()) {
  const events: string[] = []
  const sessions: (Session & { id: number })[] = []
  const connect = ({ signal }: { signal: AbortSignal }): Promise<Session> => {
    if (signal.aborted) return Promise.reject(signal.reason)
    const id = sessions.length + 1
    let broken = false
    let closed = false
    const session: Session & { id: number } = {
      id,
      get broken() {
        return broken
      },
      charge: (cents) => {
        if (cents === 666) {
          broken = true
          return Promise.reject(new Error('declined'))
        }
        return Promise.resolve(`ok ${id}:${cents}`)
      },
      close: () => {
        events.push(`close ${id}`)
        if (failCloseIds.has(id) && !closed) return Promise.reject(new Error(`close failed ${id}`))
        closed = true
        return Promise.resolve()
      },
      terminate: () => {
        events.push(`terminate ${id}`)
        closed = true
        return Promise.resolve()
      },
    }
    sessions.push(session)
    return Promise.resolve(session)
  }
  return { connect, events, sessions }
}

it('preserves charge outcomes and restores quarantined slots only on explicit reconciliation', async () => {
  const diagnostics: ResourcePoolDiagnostic<Session>[] = []
  const { connect, events } = connector(new Set([1]))
  const pool = new PaymentSessions(connect, {
    maxSessions: 2,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  })

  // The business failure leaves the session open and broken; its close failure does not replace it.
  await expect(pool.charge(666)).rejects.toThrow('declined')
  expect(pool.quarantined).toBe(1)
  expect(pool.usableCapacity).toBe(1)
  expect(diagnostics).toHaveLength(1)

  expect(await pool.reconcileQuarantined()).toBe(1)
  expect(await pool.reconcileQuarantined()).toBe(0)
  expect(pool.quarantined).toBe(0)
  expect(pool.usableCapacity).toBe(2)
  expect(events).toEqual(['close 1', 'terminate 1'])

  expect(await pool.charge(25)).toBe('ok 2:25')
  await pool.shutdown()
})

it('rejects new work on shutdown, finishes running work and survives an interrupted close wait', async () => {
  const events: string[] = []
  const started = Promise.withResolvers<void>()
  const releaseCharge = Promise.withResolvers<void>()
  const connect = ({ signal }: { signal: AbortSignal }): Promise<Session> => {
    if (signal.aborted) return Promise.reject(signal.reason)
    return Promise.resolve({
      broken: false,
      charge: async (cents) => {
        if (cents === 100) {
          started.resolve()
          await releaseCharge.promise
          events.push('charged 100')
        }
        return `ok ${cents}`
      },
      close: () => {
        events.push('closed')
        return Promise.resolve()
      },
      terminate: () => Promise.resolve(),
    })
  }
  const pool = new PaymentSessions(connect, { maxSessions: 2 })
  const running = pool.charge(100)
  await started.promise
  const abandon = new AbortController()
  const closing = pool.shutdown({ signal: abandon.signal })

  await expect(pool.charge(200)).rejects.toBeInstanceOf(ClosedError)
  abandon.abort('operator stopped waiting')
  await expect(closing).rejects.toBe('operator stopped waiting')

  releaseCharge.resolve()
  expect(await running).toBe('ok 100')
  await pool.shutdown()
  expect(events).toEqual(['charged 100', 'closed'])
})

it('reports outstanding shutdown failures through close and disposal drains on exit', async () => {
  const failure = new Error('close failed at shutdown')
  const diagnostics: ResourcePoolDiagnostic<Session>[] = []
  const { connect } = connector()
  const failingConnect = (context: { signal: AbortSignal }): Promise<Session> =>
    connect(context).then((session) => ({
      ...session,
      close: () => Promise.reject(failure),
    }))
  const pool = new PaymentSessions(failingConnect, {
    maxSessions: 1,
    onDiagnostic: (d) => diagnostics.push(d),
  })
  expect(await pool.charge(500)).toBe('ok 1:500')
  await expect(pool.shutdown()).rejects.toBe(failure)
  expect(diagnostics).toHaveLength(1)

  // A short-lived pool drains in await using before chargeOnce resolves.
  const fresh = connector()
  const events: string[] = []
  const result = await chargeOnce(async (context) => {
    const session = await fresh.connect(context)
    return {
      ...session,
      charge: (cents: number) => session.charge(cents),
      close: () => {
        events.push('disposed')
        return Promise.resolve()
      },
    }
  }, 42)
  expect(result).toBe('ok 1:42')
  expect(events).toEqual(['disposed'])
})
