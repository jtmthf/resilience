import type { RepetitionDenialReason } from '../../../packages/execution/dist/index.js'
import type { History, Physical } from './reservation.ts'
export type Outcome<T, E> =
  | Physical<T, E>
  | { kind: 'timeout' }
  | { kind: 'blocked'; reason: RepetitionDenialReason }
export interface Context<T, E> {
  started: number
  now: () => number
  history: Pick<History<T, E>, 'live' | 'count' | 'denial' | 'last'>
  transparent: boolean
}
type Resume<T, E> = (outcome: Outcome<T, E>) => Step<T, E>
export type Step<T, E> =
  | { kind: 'done'; outcome: Outcome<T, E> }
  | { kind: 'next'; resume: Resume<T, E>; until?: number; through?: readonly Policy<T, E>[] }
  | { kind: 'parallel'; resume: (results: readonly Outcome<T, E>[]) => Step<T, E> }
  | { kind: 'wait'; until: number; resume: () => Step<T, E> }
  | { kind: 'drain'; resume: () => Step<T, E> }

export interface Policy<T, E> {
  // Only policies that preserve successes may expose a raw late result.
  transparent?: boolean
  open: (ctx: Context<T, E>) => Step<T, E>
}
export function done<T, E>(outcome: Outcome<T, E>): Step<T, E> {
  return { kind: 'done', outcome }
}
export function bound<T, E>(kind: 'deadline' | 'timeout', ms: number): Policy<T, E> {
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError('invalid duration')
  return {
    transparent: true,
    open: (ctx) => ({
      kind: 'next',
      until: (kind === 'deadline' ? ctx.started : ctx.now()) + ms,
      resume: done,
    }),
  }
}
export function fallback<T, E>(value: T): Policy<T, E> {
  return {
    open: () => ({
      kind: 'next',
      resume: (result) => done(result.kind === 'failure' ? { kind: 'success', value } : result),
    }),
  }
}
export function retry<T, E>(options: {
  calls: number
  delay?: number
  wait?: boolean
  when?: (outcome: Outcome<T, E>) => boolean
}): Policy<T, E> {
  if (!Number.isSafeInteger(options.calls) || options.calls <= 0)
    throw new RangeError('invalid call limit')
  if (options.delay !== undefined && (!Number.isFinite(options.delay) || options.delay < 0))
    throw new RangeError('invalid delay')
  return {
    transparent: true,
    open(ctx) {
      let left = options.calls
      const issue = (): Step<T, E> => ({ kind: 'next', resume: decide })
      function decide(result: Outcome<T, E>): Step<T, E> {
        left--
        if (result.kind === 'blocked' && result.reason !== 'unsafe-overlap') return done(result)
        const { history } = ctx
        function again(observed: Outcome<T, E>): Step<T, E> {
          if (left <= 0 || !(options.when?.(observed) ?? observed.kind !== 'success'))
            return done(observed)
          const reason = history.denial
          if (reason) return done({ kind: 'blocked', reason })
          return options.delay
            ? { kind: 'wait', until: ctx.now() + options.delay, resume: issue }
            : issue()
        }
        if (
          options.wait &&
          (result.kind === 'timeout' ||
            (result.kind === 'blocked' && result.reason === 'unsafe-overlap')) &&
          history.denial === 'unsafe-overlap' &&
          history.live
        ) {
          return {
            kind: 'drain',
            resume() {
              const late = history.last
              if (ctx.transparent && late?.kind === 'success') return again(late)
              return again(result)
            },
          }
        }
        return again(result)
      }
      return issue()
    },
  }
}
