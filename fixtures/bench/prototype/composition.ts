// Second experiment. A policy produces instructions and synchronous continuations.
// Import the workspace build directly to keep this throwaway branch dependency-free.
import {
  checkRepetition,
  type AttemptEvidence,
  type CompletionCertainty,
  type OperationSemantics,
  type RepetitionDenialReason,
} from '../../../packages/execution/dist/index.js'

export type Physical<T, E> = { kind: 'success'; value: T } | { kind: 'failure'; error: E }
export type Outcome<T, E> =
  | Physical<T, E>
  | { kind: 'timeout' }
  | { kind: 'blocked'; reason: RepetitionDenialReason }
export interface Attempt<T, E> {
  readonly number: number
  readonly key: string | undefined
  // A fiber wrapping external work may exit first. Register the actual
  // completion source synchronously, before interruption can abandon it.
  external(): (result: Physical<T, E>) => void
}
export interface Settings<T, E> {
  semantics: OperationSemantics
  previous?: readonly AttemptEvidence[]
  classify?: ((reply: Physical<T, E>) => CompletionCertainty) | undefined
  observe?: ((event: string) => void) | undefined
}

export class History<T, E> {
  readonly #settings: Settings<T, E>
  readonly #initial: RepetitionDenialReason | undefined
  #settled: AttemptEvidence | undefined
  #listeners: Set<() => void> | undefined
  #count = 0
  #live = 0
  #last: Physical<T, E> | undefined
  constructor(settings: Settings<T, E>) {
    this.#settings = {
      classify: settings.classify,
      observe: settings.observe,
      semantics: Object.freeze({ ...settings.semantics }),
    }
    // Imported evidence is a fixed snapshot. A denial from it cannot be
    // cleared by any attempt made here. All local attempts use one fixed key.
    const initial = checkRepetition({
      semantics: this.#settings.semantics,
      attempts: settings.previous ?? [],
    })
    this.#initial = initial.eligible ? undefined : initial.reason
  }
  get count() {
    return this.#count
  }
  get live() {
    return this.#live
  }
  get last() {
    return this.#last
  }
  view(): Context<T, E>['history'] {
    return new View(this)
  }
  get denial() {
    if (this.#initial) return this.#initial
    if (!this.#settled && !this.#live) return undefined
    const attempts: AttemptEvidence[] = this.#settled ? [this.#settled] : []
    if (this.#live) attempts.push({ status: 'outstanding' })
    const decision = checkRepetition({ semantics: this.#settings.semantics, attempts })
    return decision.eligible ? undefined : decision.reason
  }
  listen(notify: () => void) {
    if (!this.#live) {
      notify()
      return () => {}
    }
    ;(this.#listeners ??= new Set()).add(notify)
    return () => {
      this.#listeners?.delete(notify)
    }
  }
  #notify(event: string) {
    try {
      this.#settings.observe?.(event)
    } catch {
      /* observation cannot change ownership */
    }
  }
  reserve() {
    const reason = this.denial
    if (reason) {
      this.#notify('blocked ' + reason)
      return { kind: 'blocked', reason } as const
    }
    const semantics = this.#settings.semantics
    const key = semantics.kind === 'keyed-idempotent' ? semantics.key : undefined
    this.#live++
    const number = ++this.#count
    let external = false
    let settled = false
    const finish = (result?: Physical<T, E>, certainty?: CompletionCertainty) => {
      if (settled) return
      settled = true
      let completion: CompletionCertainty = certainty ?? 'unknown'
      if (result) {
        completion = result.kind === 'success' ? 'completed' : 'unknown'
        try {
          completion = this.#settings.classify?.(result) ?? completion
        } catch {
          completion = 'unknown'
        }
      }
      // Prior completion outranks uncertainty, which outranks overlap.
      if (completion === 'completed' || (completion === 'unknown' && !this.#settled)) {
        this.#settled = { status: 'settled', key, completionCertainty: completion }
      }
      this.#last = result
      this.#live--
      if (this.#settings.observe) this.#notify('settled ' + number + ' ' + completion)
      if (!this.#live && this.#listeners) {
        const listeners = this.#listeners
        this.#listeners = undefined
        for (const notify of listeners) notify()
      }
    }
    const attempt: Attempt<T, E> = {
      number,
      key,
      external() {
        if (external || settled) throw Error('completion already assigned')
        external = true
        return (result) => finish(result)
      },
    }
    if (this.#settings.observe) this.#notify('started ' + number)
    return {
      kind: 'reserved' as const,
      attempt,
      withdraw: () => finish(undefined, 'not-completed'),
      complete(result?: Physical<T, E>) {
        if (!external) finish(result)
      },
    }
  }
}

class View<T, E> {
  readonly #history: History<T, E>
  constructor(history: History<T, E>) {
    this.#history = history
  }
  get count() {
    return this.#history.count
  }
  get live() {
    return this.#history.live
  }
  get last() {
    return this.#history.last
  }
  get denial() {
    return this.#history.denial
  }
}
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
