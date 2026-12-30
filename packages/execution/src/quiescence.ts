import { Deadline, type Duration, type TimeSource } from '@resiliencejs/time'

/** Whether an operation has finished everything it started. Few callers ask, so it waits for one. */
export class Quiescence {
  readonly #time: TimeSource
  #isFinished = false
  #completion: PromiseWithResolvers<void> | undefined
  /** Expired waits must detach even if the work never finishes. */
  #waits: Set<() => void> | undefined

  constructor(time: TimeSource) {
    this.#time = time
  }

  get promise(): Promise<void> {
    if (this.#completion === undefined) {
      this.#completion = Promise.withResolvers()
      if (this.#isFinished) this.#completion.resolve()
    }
    return this.#completion.promise
  }

  wait(timeout: Duration): Promise<boolean> {
    if (this.#isFinished) return Promise.resolve(true)
    return new Promise((done, reject) => {
      const waits = (this.#waits ??= new Set())
      const deadline = Deadline.after(timeout, this.#time)
      const alarm = this.#time.schedule(timeout, () => {
        waits.delete(onFinish)
        done(false)
      })
      function onFinish(): void {
        try {
          done(deadline.remaining()?.nanoseconds !== 0n)
        } catch (error) {
          reject(error)
        }
        try {
          alarm.cancel()
        } catch {
          // A broken timer must not interrupt the remaining waits.
        }
      }
      waits.add(onFinish)
    })
  }

  finish(): void {
    this.#isFinished = true
    this.#completion?.resolve()
    const waits = this.#waits
    if (waits === undefined) return
    for (const notify of waits) notify()
    waits.clear()
  }
}
