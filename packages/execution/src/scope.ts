import {
  ScopeDisposedError,
  createCancellationScope,
  type Cancellation,
  type CancellationScope,
  type CancellationSource,
} from '@resilience/cancellation'
import type { ExecutionHandle } from './handle.js'
import type { ExecutionResources } from './resources.js'

type Tracked = Pick<ExecutionHandle<unknown>, 'outstandingWork' | 'quiescence'>

interface ExecutionScopeHooks {
  /** Receives each cleanup or interrupt failure. */
  readonly onFailure: (error: unknown) => void
  /** Runs once if the scope is cancelled before it closes, ahead of its interrupts. */
  readonly onCancelled: (source: CancellationSource) => void
}

/** Calls back once a live scope is cancelled. A scope that starts cancelled never does. */
export function whenCancelled(
  scope: CancellationScope,
  callback: (cancellation: Cancellation) => void,
): void {
  // Only the listener contract is needed with ECMAScript-only declarations.
  const signal: {
    addEventListener(type: 'abort', listener: () => void, options: { once: true }): void
  } = scope.signal
  signal.addEventListener(
    'abort',
    () => {
      if (scope.cancellation) callback(scope.cancellation)
    },
    { once: true },
  )
}

export class ExecutionScope {
  readonly #quiescence: PromiseWithResolvers<void> = Promise.withResolvers()
  readonly quiescence: Promise<void> = this.#quiescence.promise
  readonly cancellation: CancellationScope
  readonly #children = new Set<Tracked>()

  readonly #cleanup: (() => void | PromiseLike<void>)[] = []
  readonly #interrupts: ((reason: unknown) => void | PromiseLike<void>)[] = []
  #closed = false
  readonly #failed: (error: unknown) => void
  readonly #pending: Promise<void>[] = []

  readonly resources: ExecutionResources = {
    use: (resource) => {
      const dispose: { iterator: symbol; asyncDispose?: symbol; dispose?: symbol } = Symbol
      if (dispose.asyncDispose === undefined || dispose.dispose === undefined)
        throw new TypeError('Missing disposal symbols')
      const asyncMethod: unknown = Reflect.get(resource, dispose.asyncDispose)
      const method: unknown = asyncMethod ?? Reflect.get(resource, dispose.dispose)
      if (typeof method !== 'function') throw new TypeError('Expected a disposable resource')
      this.resources.defer(async () => {
        const result: unknown = Reflect.apply(method, resource, [])
        if (typeof asyncMethod === 'function') await result
      })
      return resource
    },
    defer: (cleanup) => {
      if (this.#closed) throw new ScopeDisposedError()
      this.#cleanup.push(cleanup)
    },
    onCancel: (interrupt) => {
      if (this.#closed) throw new ScopeDisposedError()
      const request = this.cancellation.cancellation
      if (request) this.#interrupt(interrupt, request.reason)
      else this.#interrupts.push(interrupt)
    },
  }

  #interrupt(callback: (reason: unknown) => void | PromiseLike<void>, reason: unknown): void {
    try {
      const result: unknown = callback(reason)
      if (result !== undefined)
        this.#pending.push(Promise.resolve(result).then(() => {}, this.#failed))
    } catch (error) {
      this.#failed(error)
    }
  }

  constructor(parent: CancellationScope, { onFailure, onCancelled }: ExecutionScopeHooks) {
    this.#failed = onFailure
    this.cancellation = createCancellationScope({ parent })
    whenCancelled(this.cancellation, ({ source, reason }) => {
      if (!this.#closed) onCancelled(source)
      for (const callback of this.#interrupts.splice(0)) this.#interrupt(callback, reason)
    })
  }

  attach(child: Tracked): void {
    this.#children.add(child)
    void child.quiescence.then(() => this.#children.delete(child))
  }

  get outstandingWork(): number {
    let count = 0
    for (const child of this.#children) count += child.outstandingWork
    return count
  }

  close(reason?: unknown): void {
    this.#closed = true
    this.#interrupts.length = 0
    if (reason !== undefined) this.cancellation.cancel(reason)
    this.cancellation.dispose()
  }

  drain(): void {
    if (this.#pending.length || this.#children.size || this.#cleanup.length)
      void this.#release().then(this.#quiescence.resolve)
    else this.#quiescence.resolve()
  }

  async #release(): Promise<void> {
    await Promise.all([
      ...this.#pending,
      ...Array.from(this.#children, (child) => child.quiescence),
    ])
    while (this.#cleanup.length) {
      try {
        await this.#cleanup.pop()?.()
      } catch (error) {
        this.#failed(error)
      }
    }
  }
}
