// Synchronous, per-operation reservation and settlement. No policy or runtime dependencies.
import {
  checkRepetition,
  type AttemptEvidence,
  type CompletionCertainty,
  type OperationSemantics,
  type RepetitionDenialReason,
} from '../../../packages/execution/dist/index.js'

export type Physical<T, E> = { kind: 'success'; value: T } | { kind: 'failure'; error: E }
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
  view(): Pick<History<T, E>, 'count' | 'live' | 'last' | 'denial'> {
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
