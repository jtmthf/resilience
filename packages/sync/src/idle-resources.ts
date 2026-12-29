import {
  Deadline,
  Duration,
  type DurationInput,
  type TimeSource,
  type TimerHandle,
} from '@resiliencejs/time'
import { systemTimeSource } from '@resiliencejs/time/system'
import { LinkedQueue, type Linked } from './linked-queue.js'

/** A resource that occupies one slot of its pool, from creation through destruction. */
export interface Resource<T> extends Linked<Resource<T>> {
  expiry: Deadline | undefined
  readonly value: T
  invalid: boolean
}

/** Reuse newest first, expire oldest first, with one timer across all returns. */
export class IdleResources<T> {
  readonly #idle = new LinkedQueue<Resource<T>>()
  #idleCount = 0
  readonly #timeout: Duration | undefined
  readonly #time: Pick<TimeSource, 'monotonicNow' | 'schedule'>
  #timer: TimerHandle | undefined

  readonly #retire: (resource: Resource<T>) => void
  constructor(
    {
      idleTimeout: timeout,
      time = systemTimeSource,
    }: {
      idleTimeout: DurationInput | undefined
      time: Pick<TimeSource, 'monotonicNow' | 'schedule'> | undefined
    },
    retire: (resource: Resource<T>) => void,
  ) {
    this.#retire = retire
    this.#time = time
    this.#timeout = typeof timeout === 'string' ? Duration.parse(timeout) : timeout
    if (this.#timeout !== undefined && !(this.#timeout instanceof Duration))
      throw new TypeError('Expected a Duration or string')
  }

  get count(): number {
    return this.#idleCount
  }

  push(resource: Resource<T>): void {
    if (this.#timeout) resource.expiry = Deadline.after(this.#timeout, this.#time)
    this.#idle.push(resource)
    this.#idleCount++
    if (this.#idleCount === 1) this.#arm()
  }

  take(): Resource<T> | undefined | 'expired' {
    const resource = this.#idle.last
    if (resource?.expiry?.hasExpired === true) {
      this.#removeIdle(resource)
      this.#retire(resource)
      return 'expired'
    }
    return this.pop()
  }

  /** Pops and retires every idle resource now, then disarms the timer. */
  drain(): void {
    for (let resource = this.pop(); resource; resource = this.pop()) {
      this.#retire(resource)
    }
    this.disarmIfEmpty()
  }

  pop(): Resource<T> | undefined {
    const resource = this.#idle.last
    if (resource) this.#removeIdle(resource)
    return resource
  }

  #removeIdle(resource: Resource<T>): void {
    this.#idle.delete(resource)
    this.#idleCount--
    resource.expiry = undefined
  }

  /** Cancel only after the removed slot has been counted in its new state. */
  disarmIfEmpty(): boolean {
    if (this.#idleCount > 0 || !this.#timer) return false
    const timer = this.#timer
    this.#timer = undefined
    timer.cancel()
    return true
  }

  // A common timeout puts deadlines in return order. Only the oldest needs a timer.
  #arm(): void {
    if (this.#timer) return
    const delay = this.#idle.first?.expiry?.remaining()
    if (delay) this.#timer = this.#time.schedule(delay, this.#expire)
  }

  readonly #expire = (): void => {
    this.#timer = undefined
    while (this.#idle.first?.expiry?.hasExpired === true) {
      const resource = this.#idle.first
      this.#removeIdle(resource)
      this.#retire(resource)
    }
    this.#arm()
  }
}
