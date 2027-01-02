// Hosts fire a longer timer at once.
const LONGEST_TIMER = 2 ** 31 - 1

/** Calls back once after a time, however long that is. */
export class Countdown {
  readonly #end: () => void
  readonly #target: number
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(milliseconds: number, end: () => void) {
    this.#end = end
    this.#target = performance.now() + milliseconds
    this.#wait(milliseconds)
  }

  #wait(left: number): void {
    const next = Math.min(left, LONGEST_TIMER)
    this.#timer = setTimeout(() => {
      if (left > next) this.#wait(left - next)
      else this.#finish()
    }, next)
  }

  /**
   * Hosts can fire a timer up to a millisecond early. A larger difference means that a test fakes
   * the timers and not the clock, so the timers decide.
   */
  #finish(): void {
    const early = this.#target - performance.now()
    if (early > 0 && early <= 1) this.#timer = setTimeout(this.#end, 1)
    else this.#end()
  }

  stop(): void {
    clearTimeout(this.#timer)
  }
}
