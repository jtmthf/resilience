import { Deadline, type Duration, type TimeSource } from '@resilience/time'

export function createQuiescence(time: TimeSource): {
  quiescence: Promise<void>
  waitForQuiescence: (timeout: Duration) => Promise<boolean>
  finish: () => void
} {
  let resolve!: () => void
  const quiescence = new Promise<void>((done) => {
    resolve = done
  })
  // Expired waits must detach even if the work never finishes.
  const waits = new Set<() => void>()
  let finished = false

  function waitForQuiescence(timeout: Duration): Promise<boolean> {
    if (finished) return Promise.resolve(true)
    return new Promise((done, reject) => {
      const deadline = Deadline.after(timeout, time)
      const alarm = time.schedule(timeout, () => {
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

  function finish(): void {
    finished = true
    resolve()
    for (const notify of waits) notify()
    waits.clear()
  }

  return { quiescence, waitForQuiescence, finish }
}
