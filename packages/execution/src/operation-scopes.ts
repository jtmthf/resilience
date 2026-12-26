import type { CancellationScope } from '@resilience/cancellation'
import type { Attributes } from './attributes.js'
import { createContext, type ExecutionContext, type ExecutionRuntime } from './context.js'
import type { ExecutionHandle } from './handle.js'
import type { OperationInfo, ScopeSubject } from './identity.js'
import type { LifecyclePublisher } from './observation.js'
import { createQuiescence } from './quiescence.js'
import { ExecutionScope } from './scope.js'

/** The operation's context with these attributes. Its resources belong to the outermost scope. */
export type OperationContexts = (attributes: Attributes) => ExecutionContext

/** A live scope, whose existence proves that the operation began and so has a context. */
export interface OpenScope {
  readonly scope: ExecutionScope
  readonly contextWith: OperationContexts
}

interface OperationScopesOptions {
  readonly operation: OperationInfo
  readonly runtime: ExecutionRuntime
  /** Attributes of the operation itself, before any policy overrides them. */
  readonly attributes: Attributes
  /** The scope of the whole operation, which is disposed once it settles and its layers return. */
  readonly cancellation: CancellationScope
  readonly publisher: LifecyclePublisher | undefined
  readonly onCleanupFailure: (subject: ScopeSubject, error: unknown) => void
}

/** Opens the scopes of one operation and decides when all of them have been released. */
export class OperationScopes {
  readonly #options: OperationScopesOptions
  readonly #quiescence: ReturnType<typeof createQuiescence>
  /** The outermost scope. Absent until the operation begins. */
  #root: OpenScope | undefined
  #rootReturned = false
  #settled = false

  constructor(options: OperationScopesOptions) {
    this.#options = options
    this.#quiescence = createQuiescence(options.runtime.time)
  }

  get isSettled(): boolean {
    return this.#settled
  }

  /** Absent if the operation never began. */
  get contextWith(): OperationContexts | undefined {
    return this.#root?.contextWith
  }

  /** Attempts of child operations that have yet to finish. */
  get outstandingWork(): number {
    return this.#root?.scope.outstandingWork ?? 0
  }

  get completion(): Pick<ExecutionHandle<unknown>, 'quiescence' | 'waitForQuiescence'> {
    const { quiescence, waitForQuiescence } = this.#quiescence
    return { quiescence, waitForQuiescence }
  }

  /** Opens a scope for one layer. Only the outermost layer has nothing enclosing it. */
  open(
    call: {
      readonly enclosing: OpenScope | undefined
      /** Bounds the layer. It can end before the enclosing scope does. */
      readonly cancellation: CancellationScope
    },
    subject: ScopeSubject,
  ): OpenScope {
    const { publisher, onCleanupFailure } = this.#options
    const scope = new ExecutionScope(call.cancellation, {
      onFailure(error): void {
        publisher?.cleanupFailed(subject)
        onCleanupFailure(subject, error)
      },
      onCancelled(source): void {
        publisher?.scopeCancelled(source, subject)
      },
    })
    if (call.enclosing) {
      call.enclosing.scope.attach(scope)
      return { scope, contextWith: call.enclosing.contextWith }
    }
    this.#root = { scope, contextWith: this.#contextsIn(scope) }
    return this.#root
  }

  #contextsIn(scope: ExecutionScope): OperationContexts {
    const { operation, runtime, attributes: rootAttributes } = this.#options
    const source = { fields: { operation, runtime }, scope }
    const rootContext = createContext(source, rootAttributes)
    return (attributes) =>
      attributes === rootAttributes ? rootContext : createContext(source, attributes)
  }

  /**
   * Call once a layer returns. Inner layers can release as they finish. The
   * outermost must also wait for settlement, which may come before or after.
   */
  layerReturned(scope: ExecutionScope): void {
    if (scope !== this.#root?.scope) return scope.drain()
    this.#rootReturned = true
    this.#releaseWhenDone()
  }

  /** Call as soon as the outcome is decided, before publishing it. */
  markSettled(): void {
    this.#settled = true
  }

  /** Call once settlement is published, or has failed. */
  settlementEnded(): void {
    if (this.#settled) this.#releaseWhenDone()
    else this.#options.cancellation.dispose()
  }

  #releaseWhenDone(): void {
    const root = this.#root?.scope
    if (!this.#settled || (root && !this.#rootReturned)) return
    this.#options.cancellation.dispose()
    if (root) {
      root.drain()
      void root.quiescence.then(() => this.#complete())
    } else this.#complete()
  }

  #complete(): void {
    this.#quiescence.finish()
    this.#options.publisher?.operationQuiescent()
  }
}
