import {
  ScopeDisposedError,
  createCancellationScope,
  type CancellationScope,
} from '@resilience/cancellation'
import type { ExecutionResources } from './context.js'
import type { ExecutionHandle } from './index.js'

type Tracked = Pick<ExecutionHandle<unknown>, 'outstandingWork' | 'quiescence'>

export class ExecutionScope {
  #finish!: () => void
  readonly quiescence: Promise<void> = new Promise<void>((resolve) => {
    this.#finish = resolve
  })
  readonly cancellation: CancellationScope
  readonly #children = new Set<Tracked>()

  readonly #cleanup: Array<() => void | PromiseLike<void>> = []
  readonly #interrupts: Array<(reason: unknown) => void> = []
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

  #interrupt(callback: (reason: unknown) => void, reason: unknown): void {
    try {
      const result: unknown = callback(reason)
      if (result !== undefined)
        this.#pending.push(Promise.resolve(result).then(() => {}, this.#failed))
    } catch (error) {
      this.#failed(error)
    }
  }

  constructor(parent: CancellationScope, failed: (error: unknown) => void) {
    this.#failed = failed
    this.cancellation = createCancellationScope({ parent })
    const signal: {
      addEventListener(type: 'abort', callback: () => void, options: { once: true }): void
    } = this.cancellation.signal
    signal.addEventListener(
      'abort',
      () => {
        for (const callback of this.#interrupts.splice(0))
          this.#interrupt(callback, this.cancellation.cancellation?.reason)
      },
      { once: true },
    )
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
      void this.#release().then(this.#finish)
    else this.#finish()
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
