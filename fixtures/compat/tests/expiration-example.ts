import { Queue, WaitExpiredError, type QueueOptions } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'
import type { MonotonicInstant } from '@resiliencejs/time'

export interface Ride {
  readonly passenger: string
  /** When the passenger gives up, on the clock of the dispatcher. */
  readonly needed?: MonotonicInstant | undefined
}

export interface RideDispatcherOptions {
  readonly maxRides: number
  /** Receives each ride that no driver took in time. */
  readonly apologize: (ride: Ride) => void | Promise<void>
  /** Tests can control the time. */
  readonly time?: QueueOptions<Ride>['time']
}

/** Offers rides to drivers, but never one that the passenger has given up on. */
export class RideDispatcher {
  readonly #rides: Queue<Ride>

  constructor({ maxRides, apologize, time }: RideDispatcherOptions) {
    this.#rides = new Queue<Ride>({
      capacity: { count: maxRides },
      onDiscard: (ride, reason) => (reason === 'expired' ? apologize(ride) : undefined),
      time,
    })
  }

  /**
   * Waits up to two seconds for a place. Returns false if there was none, and the passenger can
   * try elsewhere. A ride that has a place is offered for five minutes, or until it is needed.
   */
  async request(ride: Ride, options?: WaitOptions): Promise<boolean> {
    try {
      await this.#rides.enqueue(ride, {
        ...options,
        maxWait: '2s',
        item: { lifetime: '5m', deadline: ride.needed },
      })
      return true
    } catch (error) {
      if (WaitExpiredError.is(error)) return false
      throw error
    }
  }

  /** Gives a driver the next ride, or undefined if none comes up within a minute. */
  async next(options?: WaitOptions): Promise<Ride | undefined> {
    try {
      const { value } = await this.#rides.dequeue({ ...options, maxWait: '1m' })
      return value
    } catch (error) {
      if (WaitExpiredError.is(error)) return undefined
      throw error
    }
  }
}
