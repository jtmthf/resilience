/**
 * A synchronous source of uniform random samples. Any object with a matching
 * `next` method qualifies.
 */
export interface RandomSource {
  /** Draws the next sample, a finite number in `[0, 1)`. */
  next(): number
}

/**
 * The production random source, drawing each sample from `Math.random()`. It
 * is not suitable for security-sensitive values. Use a source from
 * `@resiliencejs/schedule/testing` where samples must be reproducible.
 */
export const systemRandom: RandomSource = Object.freeze({
  next(): number {
    return Math.random()
  },
})
