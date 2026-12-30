import type { CancellationScope } from '@resiliencejs/cancellation'
import type { Attributes } from './attributes.js'
import type {
  AttemptContext,
  ExecutionContext,
  ExecutionRuntime,
  PolicyContext,
} from './context.js'
import type { AttemptInfo, OperationInfo, PolicyInfo } from './identity.js'
import type { AttemptScope, OperationScope } from './layer.js'
import type { ExecutionResources } from './resources.js'
import type { OperationStorage } from './storage.js'

/** Finds the scope of a context this package created, so that children can attach to it. */
let findScope: (context: object) => OperationScope | undefined = () => undefined

export function scopeOf(context: ExecutionContext): OperationScope | undefined {
  return findScope(context)
}

/** Supplies the scope of a context, which may be created only when something asks for it. */
interface ScopeSource<Scope> {
  readonly scope: Scope
  /** Bounds the scope and shares its signal, so that reading that does not have to create it. */
  readonly limit?: CancellationScope | undefined
}

/**
 * Reads everything from its scope on demand, because most work uses little of its context.
 * Methods are bound, so that a context can be destructured.
 */
class ScopedContext<Scope extends OperationScope> {
  readonly #source: ScopeSource<Scope>
  readonly #attributes: Attributes

  constructor(source: ScopeSource<Scope>, attributes: Attributes) {
    this.#source = source
    this.#attributes = attributes
  }

  static {
    findScope = (context: object): OperationScope | undefined =>
      #source in context ? context.#source.scope : undefined
  }

  protected get scope(): Scope {
    return this.#source.scope
  }

  /** Give this to a derived context, which then also sees any limit and creates nothing early. */
  protected get source(): ScopeSource<Scope> {
    return this.#source
  }

  get attributes(): Attributes {
    return this.#attributes
  }

  get operation(): OperationInfo {
    return this.scope.services.operation
  }

  get runtime(): ExecutionRuntime {
    return this.scope.services.runtime
  }

  get signal(): ExecutionContext['signal'] {
    return (this.#source.limit ?? this.scope.cancellation).signal
  }

  get deadline(): ExecutionContext['deadline'] {
    return (this.#source.limit ?? this.scope).deadline
  }

  get use(): ExecutionResources['use'] {
    return (resource) => this.scope.use(resource)
  }

  get defer(): ExecutionResources['defer'] {
    return (cleanup) => this.scope.defer(cleanup)
  }

  get onCancel(): ExecutionResources['onCancel'] {
    return (interrupt) => this.scope.onCancel(interrupt)
  }
}

/**
 * Whether the scope of a context has been cancelled or has run out of time, even if its
 * timer has yet to fire. Unlike reading its signal, this creates nothing.
 */
export function isInterrupted(context: ExecutionContext): boolean {
  return requireScope(context).interrupted !== undefined
}

/** The signal of a context, or undefined if nothing could ever abort it while its scope runs. */
export function signalIfInterruptible(
  context: ExecutionContext,
): ExecutionContext['signal'] | undefined {
  return requireScope(context).isInterruptible ? context.signal : undefined
}

function requireScope(context: ExecutionContext): OperationScope {
  const scope = findScope(context)
  if (scope === undefined) throw new TypeError('Expected an execution context')
  return scope
}

/** The context of the operation itself, whose resources belong to its outermost scope. */
export class OperationContextView
  extends ScopedContext<OperationScope>
  implements ExecutionContext
{
  get withAttribute(): ExecutionContext['withAttribute'] {
    return (key, value) => new OperationContextView(this.source, this.attributes.with(key, value))
  }
}

export class AttemptContextView extends ScopedContext<AttemptScope> implements AttemptContext {
  get attempt(): AttemptInfo {
    return this.scope.attempt
  }

  get withAttribute(): AttemptContext['withAttribute'] {
    return (key, value) => new AttemptContextView(this.source, this.attributes.with(key, value))
  }
}

export interface PolicyScope extends OperationScope {
  readonly policy: PolicyInfo
  emitEvent(type: string, payload: () => unknown): void
}

export class PolicyContextView extends ScopedContext<PolicyScope> implements PolicyContext {
  get policy(): PolicyInfo {
    return this.scope.policy
  }

  get storage(): OperationStorage {
    return this.scope.services.storage
  }

  get emitEvent(): PolicyContext['emitEvent'] {
    return (type, payload) => this.scope.emitEvent(type, payload)
  }

  get withAttribute(): PolicyContext['withAttribute'] {
    return (key, value) => new PolicyContextView(this.source, this.attributes.with(key, value))
  }
}
