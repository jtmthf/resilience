import { DrainController } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

/** Runs background jobs, and can hold new ones back while a database is migrated or the process stops. */
export class JobRunner {
  readonly #jobs = new DrainController()

  /** How many jobs have yet to finish and clean up. */
  get running(): number {
    return this.#jobs.snapshot().participants
  }

  /** Returns false, without starting the job, while jobs are paused or once the runner has stopped. */
  async run(job: () => Promise<void>): Promise<boolean> {
    const result = this.#jobs.tryRegister()
    if (result.kind !== 'registered') return false
    try {
      await job()
      return true
    } finally {
      result.registration.release()
    }
  }

  /**
   * Refuses new jobs and waits for the running ones. Returns whether they have all finished, which is
   * false if somebody resumes first. If the wait is interrupted, jobs stay paused.
   */
  async pause(options?: WaitOptions): Promise<boolean> {
    const { kind } = await this.#jobs.drain(options)
    return kind === 'drained'
  }

  /** Accepts jobs again. Returns false if the runner has stopped. */
  resume(): boolean {
    return this.#jobs.resume()
  }

  /** Refuses new jobs for good and waits for the running ones. */
  async stop(options?: WaitOptions): Promise<void> {
    this.#jobs.close()
    await this.#jobs.drain(options)
  }
}
