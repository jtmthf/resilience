export const budgets = { grace: '10s', cancellationWait: '2s' } as const

/** A component that stops when told to, and counts the calls it receives. */
export class Controlled {
  readonly #work = Promise.withResolvers<void>()
  readonly #called = Promise.withResolvers<void>()
  started = 0
  cancelled = 0

  /** Settles once it is asked to stop. */
  get called(): Promise<void> {
    return this.#called.promise
  }

  readonly stop = (): Promise<void> => {
    this.started++
    this.#called.resolve()
    return this.#work.promise
  }

  readonly cancel = (): void => {
    this.cancelled++
  }

  finish(): void {
    this.#work.resolve()
  }

  fail(error: unknown): void {
    this.#work.reject(error)
  }
}

export const controlled = (): Controlled => new Controlled()

/** How often each component was asked to stop. */
export const started = (...components: Controlled[]): number[] =>
  components.map((component) => component.started)
