// No interpreter. The caller composes the guarded leaf with native Effect operators.
import { Cause, Effect, Exit, Result } from 'effect'
import type { RepetitionDenialReason } from '../../../packages/execution/dist/index.js'
import { History, type Attempt, type Physical, type Settings } from './reservation.ts'

export class UnsafeRepeat {
  readonly _tag = 'UnsafeRepeat'
  readonly reason: RepetitionDenialReason
  constructor(reason: RepetitionDenialReason) {
    this.reason = reason
  }
}

interface Operation<T, E, R> {
  attempt: Effect.Effect<T, E | UnsafeRepeat, R>
  drain: Effect.Effect<Physical<T, E> | undefined>
}

export function guard<T, E, R>(
  settings: Settings<NoInfer<T>, NoInfer<E>>,
  work: (attempt: Attempt<T, E>) => Effect.Effect<T, E, R>,
) {
  return function use<A, F, Env>(
    body: (operation: Operation<T, E, R>) => Effect.Effect<A, F, Env>,
  ): Effect.Effect<A, F, Env> {
    return Effect.suspend(() => {
      const history = new History<T, E>(settings)
      let active = true
      const attempt = Effect.suspend(() => {
        // Install the finalizer before reservation. Ticket storage belongs to
        // this evaluation, even when multiple fibers reuse the same Effect.
        let ticket: ReturnType<History<T, E>['reserve']> | undefined
        const run = Effect.suspend((): Effect.Effect<T, E | UnsafeRepeat, R> => {
          if (!active) return Effect.interrupt
          ticket = history.reserve()
          if (ticket.kind === 'blocked') return Effect.fail(new UnsafeRepeat(ticket.reason))
          return work(ticket.attempt)
        })
        return Effect.onExit(run, (exit) =>
          Effect.sync(() => {
            if (ticket?.kind !== 'reserved') return
            if (Exit.isSuccess(exit)) {
              ticket.complete({ kind: 'success', value: exit.value })
              return
            }
            const cause = exit.cause
            if (!Cause.hasDies(cause) && !Cause.hasInterrupts(cause)) {
              const error = Cause.findError(cause)
              if (Result.isSuccess(error) && !(error.success instanceof UnsafeRepeat)) {
                ticket.complete({ kind: 'failure', error: error.success })
                return
              }
            }
            ticket.complete()
          }),
        )
      })
      const drain = Effect.callback<Physical<T, E> | undefined>((resume) => {
        const remove = history.listen(() => resume(Effect.succeed(history.last)))
        return Effect.sync(remove)
      })
      return Effect.ensuring(
        Effect.suspend(() => body({ attempt, drain })),
        Effect.sync(() => {
          active = false
        }),
      )
    })
  }
}

// Use only for Promise-backed dependencies. The observed Promise must cover
// the full transport lifetime, including any response-body consumption.
export function transport<T>(
  attempt: Attempt<T, unknown>,
  send: (signal: AbortSignal) => Promise<T>,
) {
  return Effect.tryPromise({
    try(signal) {
      const finish = attempt.external()
      try {
        return send(signal).then(
          (value) => {
            finish({ kind: 'success', value })
            return value
          },
          (error: unknown) => {
            finish({ kind: 'failure', error })
            throw error
          },
        )
      } catch (error) {
        finish({ kind: 'failure', error })
        throw error
      }
    },
    catch: (error) => error,
  })
}
