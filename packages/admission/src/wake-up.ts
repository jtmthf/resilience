import type { Duration, Timer, TimerHandle } from '@resiliencejs/time'

/** A time to look at the queue again, for a scheduler or an expiration. Owns the timer once one is needed. */
export class WakeUp {
  readonly kind = 'wake'
  readonly delay: Duration
  #timer: TimerHandle | 'fired' | undefined

  constructor(delay: Duration) {
    this.delay = delay
  }

  get started(): boolean {
    return this.#timer !== undefined && this.#timer !== 'fired'
  }

  get fired(): boolean {
    return this.#timer === 'fired'
  }

  /** @throws whatever the time source throws. There is no timer then. */
  start(time: Timer, onWake: (wakeUp: WakeUp) => void): void {
    const timer = time.schedule(this.delay, () => {
      this.#timer = 'fired'
      onWake(this)
    })
    if (this.fired) throw new RangeError('Expected the time source to run timers on a later turn')
    this.#timer = timer
  }

  cancel(): void {
    const timer = this.#timer
    this.#timer = undefined
    try {
      if (timer !== 'fired') timer?.cancel()
    } catch {
      // The change that made the timer needless took effect. The timer has none if it still fires.
    }
  }
}
