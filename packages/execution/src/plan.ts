import { attemptLayer } from './attempt-invocation.js'
import type { LifecycleObserver } from './events.js'
import type { Layer, RuntimePolicy } from './layer.js'
import type { Reaction } from './policy.js'
import { nestPolicies } from './policy-invocation.js'

/** What stays the same for every operation that a pipeline runs, worked out on first use. */
export class Plan {
  readonly policies: readonly RuntimePolicy[]
  readonly observers: readonly LifecycleObserver[]
  #demanding: { readonly policy: RuntimePolicy | undefined } | undefined
  #innermostFirst: readonly RuntimePolicy[] | undefined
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

  get innermostFirst(): readonly RuntimePolicy[] {
    this.#innermostFirst ??= [...this.policies].reverse()
    return this.#innermostFirst
  }

  /** Whether application code can see only the context of its own work, and no outcomes. */
  get isPrivate(): boolean {
    this.#isPrivate ??= this.policies.every(({ reaction }) => reaction?.isPrivate === true)
    return this.#isPrivate
  }

  /** Whether every policy can wait until the work has finished before it does anything. */
  get isDeferrable(): boolean {
    this.#isDeferrable ??=
      this.isPrivate &&
      this.observers.length === 0 &&
      this.policies.every(({ reaction }) => reaction !== undefined && reaction.begin === undefined)
    return this.#isDeferrable
  }

  /** How the kernel can repeat the work itself, if the policy next to the work allows it. */
  get repeat(): Reaction<unknown>['repeat'] {
    return this.innermostFirst[0]?.reaction?.repeat
  }

  get layer(): Layer {
    this.#layer ??= nestPolicies(this.policies, attemptLayer)
    return this.#layer
  }
}
