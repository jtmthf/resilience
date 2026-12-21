import { describeType } from './describe-type.js'
import type { RandomSource } from './random.js'

const SEED_LIMIT = 2n ** 64n
const GOLDEN_GAMMA = 0x9e3779b97f4a7c15n
const SAMPLE_SCALE = 2 ** -53

/**
 * Creates an independent SplitMix64 source that replays the same samples for
 * the same seed on every supported host and in every compatible version.
 *
 * The seed is the generator's initial unsigned 64-bit state: an integer from 0
 * through 2^64 - 1. A number must be a safe integer and names the same seed as
 * the equal bigint. Other values throw instead of being wrapped or rounded.
 *
 * Each draw takes the next 64-bit SplitMix64 output `z` and returns its 53 most
 * significant bits as a fraction, `(z >> 11) × 2^-53`.
 */
export function createSeededRandom(seed: number | bigint): RandomSource {
  let state = seedState(seed)
  return Object.freeze({
    next(): number {
      state = BigInt.asUintN(64, state + GOLDEN_GAMMA)
      let z = state
      z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n)
      z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn)
      z ^= z >> 31n
      return Number(z >> 11n) * SAMPLE_SCALE
    },
  })
}

function seedState(seed: unknown): bigint {
  if (typeof seed !== 'number' && typeof seed !== 'bigint') {
    throw new TypeError(`Expected a seed as a number or bigint, received ${describeType(seed)}`)
  }
  if (typeof seed === 'number' && !Number.isSafeInteger(seed)) {
    throw new RangeError(`A number seed must be a safe integer, received ${seed}`)
  }
  const state = BigInt(seed)
  if (state < 0n || state >= SEED_LIMIT) {
    throw new RangeError(`A seed must be between 0 and 2^64 - 1, received ${seed}`)
  }
  return state
}
