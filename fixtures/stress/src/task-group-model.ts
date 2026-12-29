export type Outcome = string

export const SUCCESS: Outcome = 'success'

/** A child that is not a group. It ends when the workload releases it, or earlier if it cooperates. */
export interface ModelChild {
  readonly kind: 'child'
  readonly id: number
  readonly order: number
  readonly parent: ModelGroup
  /** Whether cancellation ends it. Otherwise it settles late. */
  readonly cooperative: boolean
  /** A tracked child has work that outlives its outcome. */
  readonly tracked: boolean
  outcome: Outcome | undefined
}

type Member = ModelChild | ModelGroup

/** Combines failures as a group does. Every failure in a run has its own text. */
export function combined(failures: readonly Outcome[]): Outcome {
  return failures.length === 1 ? String(failures[0]) : `[${failures.join()}]`
}

/** A group and those nested in it, following the rules of `TaskGroup`. It handles a whole cascade in one call. */
export class ModelGroup {
  readonly kind = 'group'
  readonly id: number
  readonly order: number
  readonly parent: ModelGroup | undefined
  readonly cancelsSiblings: boolean
  readonly #live = new Set<Member>()
  readonly #failures: { readonly order: number; readonly outcome: Outcome }[] = []
  #admitted = 0
  #joined = false
  cancellation: Outcome | undefined
  outcome: Outcome | undefined

  constructor({
    id,
    parent,
    cancelsSiblings,
  }: {
    readonly id: number
    readonly parent?: ModelGroup
    readonly cancelsSiblings: boolean
  }) {
    this.id = id
    this.parent = parent
    this.cancelsSiblings = cancelsSiblings
    this.order = parent === undefined ? 0 : parent.#admit(this)
  }

  get closed(): boolean {
    return this.#joined || this.cancellation !== undefined
  }

  get joined(): boolean {
    return this.#joined
  }

  add(child: Pick<ModelChild, 'id' | 'cooperative' | 'tracked'>): ModelChild {
    const member: ModelChild = {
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

  get liveCount(): number {
    return this.#live.size
  }

  isLive(child: ModelChild): boolean {
    return this.#live.has(child)
  }

  settle(child: ModelChild, outcome: Outcome): void {
    child.outcome = outcome
    if (!child.tracked) this.#live.delete(child)
    this.#report(child.order, outcome)
    this.#complete()
  }

  /** Ends the work that outlived the outcome of a tracked child. */
  finish(child: ModelChild): void {
    this.#live.delete(child)
    this.#complete()
  }

  cancel(reason: Outcome): void {
    if (this.outcome !== undefined || this.cancellation !== undefined) return
    this.cancellation = reason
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
