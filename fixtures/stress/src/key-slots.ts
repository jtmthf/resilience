import type { RandomSource } from '@resiliencejs/schedule'
import type { RetentionProbe } from './retention.ts'
import { randomInteger } from './semaphore.ts'

/** Keys that half of the callers use, so that these keep callers waiting. */
const HOT = 4
const COLD = 256
/** A share of the keys shows a leak without spending the run on weak references. */
const TRACKING_INTERVAL = 10

interface KeySlot {
  key: object
}

/**
 * Picks object keys for a random run. The hot ones live throughout. Half the time a free cold one
 * comes back, soon after it was forgotten. Otherwise a new object replaces it, and nothing should
 * keep the old one.
 */
export class KeySlots {
  readonly #slots: readonly KeySlot[] = Array.from({ length: HOT + COLD }, () => ({ key: {} }))
  readonly #random: RandomSource
  readonly #probe: RetentionProbe
  #created = 0

  constructor({
    random,
    probe,
  }: {
    readonly random: RandomSource
    readonly probe: RetentionProbe
  }) {
    this.#random = random
    this.#probe = probe
  }

  pick(isActive: (key: object) => boolean): object {
    const hot = this.#random.next() < 0.5
    const [min, max] = hot ? [0, HOT - 1] : [HOT, HOT + COLD - 1]
    const slot = this.#slots[randomInteger(this.#random, { min, max })]
    if (slot === undefined) throw new Error('Key index out of range')
    if (!hot && !isActive(slot.key) && this.#random.next() < 0.5) {
      slot.key = {}
      if (this.#created % TRACKING_INTERVAL === 0) this.#probe.track(slot.key)
      this.#created += 1
    }
    return slot.key
  }

  /** Lets go of every key, so that only the primitive could still hold one. */
  clear(): void {
    for (const slot of this.#slots) slot.key = {}
  }
}
