export type Outcome = string

export const SUCCESS: Outcome = 'success'

/** A child that is not a group. It ends when the workload releases it, or earlier if it cooperates. */
export interface ChildRules {
  readonly kind: 'child'
  readonly id: number
  readonly order: number
  readonly parent: GroupRules
  /** Whether cancellation ends it. Otherwise it settles late. */
  readonly cooperative: boolean
  /** A tracked child has work that outlives its outcome. */
  readonly tracked: boolean
  outcome: Outcome | undefined
}

type Member = ChildRules | GroupRules

/** Combines failures as a group does. Every failure in a run has its own text. */
export function combined(failures: readonly Outcome[]): Outcome {
  return failures.length === 1 ? String(failures[0]) : `[${failures.join()}]`
}

/** What a group and those nested in it must do. It handles a whole cascade in one call. */
export class GroupRules {
  readonly kind = 'group'
  readonly id: number
  readonly order: number
  readonly parent: GroupRules | undefined
  readonly cancelsSiblings: boolean
  readonly #live = new Set<Member>()
  readonly #failures: { readonly order: number; readonly outcome: Outcome }[] = []
  #admitted = 0
  #closed = false
  #joined = false
  cancellation: Outcome | undefined
  outcome: Outcome | undefined

  constructor({
    id,
    parent,
    cancelsSiblings,
  }: {
    readonly id: number
    readonly parent?: GroupRules
    readonly cancelsSiblings: boolean
  }) {
    this.id = id
    this.parent = parent
    this.cancelsSiblings = cancelsSiblings
    this.order = parent === undefined ? 0 : parent.#admit(this)
  }

  get closed(): boolean {
    return this.#closed
  }

  get joined(): boolean {
    return this.#joined
  }

  add(child: Pick<ChildRules, 'id' | 'cooperative' | 'tracked'>): ChildRules {
    const member: ChildRules = {
      ...child,
      kind: 'child',
      order: this.#admitted,
      parent: this,
      outcome: undefined,
    }
    this.#admit(member)
    return member
  }

  #admit(member: Member): number {
    this.#live.add(member)
    return this.#admitted++
  }

  isLive(child: ChildRules): boolean {
    return this.#live.has(child)
  }

  settle(child: ChildRules, outcome: Outcome): void {
    child.outcome = outcome
    if (!child.tracked) this.#live.delete(child)
    this.#report(child.order, outcome)
    this.#complete()
  }

  /** Ends the work that outlived the outcome of a tracked child. */
  finish(child: ChildRules): void {
    this.#live.delete(child)
    this.#complete()
  }

  cancel(reason: Outcome): void {
    if (this.outcome !== undefined || this.cancellation !== undefined) return
    this.cancellation = reason
    this.#closed = true
    for (const member of this.#live) {
      if (member.kind === 'group') member.cancel(reason)
      else if (member.cooperative && member.outcome === undefined) {
        member.outcome = reason
        if (!member.tracked) this.#live.delete(member)
      }
    }
    this.#complete()
  }

  join(): void {
    this.#closed = true
    this.#joined = true
    this.#complete()
  }

  #report(order: number, outcome: Outcome): void {
    // Passing on the cancellation is not a failure of its own.
    if (outcome === SUCCESS || outcome === this.cancellation) return
    this.#failures.push({ order, outcome })
    if (this.cancelsSiblings) this.cancel(outcome)
  }

  #complete(): void {
    if (this.outcome !== undefined || !this.#joined || this.#live.size > 0) return
    const failures = this.#failures.toSorted((left, right) => left.order - right.order)
    this.outcome =
      failures.length > 0
        ? combined(failures.map(({ outcome }) => outcome))
        : (this.cancellation ?? SUCCESS)
    if (this.parent === undefined) return
    this.parent.#live.delete(this)
    this.parent.#report(this.order, this.outcome)
    this.parent.#complete()
  }
}
