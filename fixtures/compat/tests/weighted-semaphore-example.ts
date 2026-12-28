import { Semaphore, type WaitOptions } from '@resiliencejs/sync'

export interface Job<Result> {
  /** Connections the job opens, no more than the pool allows. */
  readonly connections: number
  readonly run: () => Promise<Result>
}

/** Runs jobs in arrival order while the connections they use fit the current limit. */
export class JobRunner {
  readonly #connections: Semaphore

  constructor(maxConnections: number) {
    this.#connections = new Semaphore(maxConnections)
  }

  run<Result>(job: Job<Result>, options?: WaitOptions): Promise<Result> {
    return this.#connections.run(job.run, { ...options, weight: job.connections })
  }

  /** Jobs that have started keep their connections, even above a lower limit. Zero pauses new jobs. */
  limit(connections: number): void {
    this.#connections.resize(connections)
  }

  get waiting(): number {
    return this.#connections.pending
  }
}
