import { Duration } from '@resiliencejs/time'
import { attemptLayer } from './attempt-invocation.js'
import type { LifecycleObserver } from './events.js'
import type { Layer, RuntimePolicy } from './layer.js'
import { nestPolicies } from './policy-invocation.js'
import { reactionOf, type Reaction } from './reaction.js'

/** A policy with the reaction that the kernel runs in its place, if it has one. */
interface PlannedPolicy {
  readonly policy: RuntimePolicy
  readonly reaction: Reaction<unknown> | undefined
}

/** What stays the same for every operation that a pipeline runs, worked out on first use. */
export class Plan {
  readonly policies: readonly RuntimePolicy[]
  readonly observers: readonly LifecycleObserver[]
  #demanding: { readonly policy: RuntimePolicy | undefined } | undefined
  #innermostFirst: readonly PlannedPolicy[] | undefined
  #isPrivate: boolean | undefined
  #isDeferrable: boolean | undefined
  #layer: Layer | undefined

  constructor(policies: readonly RuntimePolicy[], observers: readonly LifecycleObserver[]) {
    this.policies = policies
    this.observers = observers
  }

  /** The first policy that requires explicit semantics. */
  get demanding(): RuntimePolicy | undefined {
    this.#demanding ??= {
      policy: this.policies.find(({ requiresSemantics }) => requiresSemantics === true),
    }
    return this.#demanding.policy
  }

  get innermostFirst(): readonly PlannedPolicy[] {
    this.#innermostFirst ??= this.policies
      .map((policy) => ({ policy, reaction: reactionOf(policy) }))
      .reverse()
    return this.#innermostFirst
  }

  /** Whether application code can see only the context of its own work, and no outcomes. */
  get isPrivate(): boolean {
    this.#isPrivate ??= this.innermostFirst.every(({ reaction }) => reaction?.isPrivate === true)
    return this.#isPrivate
  }

  /** The budget of the policy next to the work, if it has one. */
  get budget(): Duration | undefined {
    return this.innermostReaction?.budget
  }

  /** Whether every policy can wait until the work has finished before it does anything. */
  get isDeferrable(): boolean {
    this.#isDeferrable ??=
      this.isPrivate &&
      this.observers.length === 0 &&
      this.innermostFirst.every(
        ({ reaction }, index) =>
          reaction !== undefined &&
          reaction.begin === undefined &&
          // A limit around other policies has to outlive each attempt, which then needs a scope
          // of its own. One without any time starts nothing.
          (reaction.budget === undefined ||
            (index === 0 && !reaction.budget.equals(Duration.zero))),
      )
    return this.#isDeferrable
  }

  /** The reaction next to the work, which decides first whether the work is repeated. */
  get innermostReaction(): Reaction<unknown> | undefined {
    return this.innermostFirst[0]?.reaction
  }

  get layer(): Layer {
    this.#layer ??= nestPolicies(this.policies, attemptLayer)
    return this.#layer
  }
}
