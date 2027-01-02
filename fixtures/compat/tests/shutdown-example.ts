import { DrainController, Shutdown, type ShutdownOptions } from '@resiliencejs/admission'

/** Work that nobody waits for, such as sending a receipt. Each job should end early if its signal aborts. */
export class BackgroundJobs {
  readonly #jobs = new DrainController()
  readonly #abort = new AbortController()

  /** Returns false, without starting the job, once the service is shutting down. */
  start(job: (signal: AbortSignal) => Promise<void>): boolean {
    const result = this.#jobs.tryRegister()
    if (result.kind !== 'registered') return false
    void job(this.#abort.signal)
      .catch(() => {})
      .finally(() => result.registration.release())
    return true
  }

  /** Refuses new jobs and waits until the last one has finished. */
  async stop(): Promise<void> {
    this.#jobs.close()
    await this.#jobs.drain()
  }

  cancel(): void {
    this.#abort.abort()
  }
}

export interface Service {
  /** Stops listening and waits for the requests that are being served. */
  readonly server: { readonly close: () => Promise<void>; readonly disconnectAll: () => void }
  readonly jobs: BackgroundJobs
  readonly database: { readonly close: () => Promise<void> }
  readonly cache: { readonly close: () => Promise<void> }
}

/** Requests start jobs, and both use the database and the cache, so those close last. */
export function shutdownOf(
  { server, jobs, database, cache }: Service,
  options?: Pick<ShutdownOptions, 'time'>,
): Shutdown<'server' | 'jobs' | 'database' | 'cache'> {
  return new Shutdown({
    ...options,
    grace: '20s',
    cancellationWait: '5s',
    stages: [
      { server: { stop: () => server.close(), cancel: () => server.disconnectAll() } },
      { jobs: { stop: () => jobs.stop(), cancel: () => jobs.cancel() } },
      { database: () => database.close(), cache: () => cache.close() },
    ],
  })
}
