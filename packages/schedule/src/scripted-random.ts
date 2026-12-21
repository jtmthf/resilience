import { describeType } from './describe-type.js'
import type { RandomSource } from './random.js'

export interface ScriptedRandomOptions {
  /**
   * What a draw past the last sample does: `'throw'` (the default) fails, so
   * unexpected draws surface, and `'repeat'` restarts the script.
   */
  readonly onExhausted?: 'throw' | 'repeat'
}

/**
 * Creates an independent source that returns the given samples exactly and in
 * order. The script is copied and every sample must lie in `[0, 1)`. By default
 * drawing more samples than the script holds throws an error.
 */
export function createScriptedRandom(
  samples: readonly number[],
  options: ScriptedRandomOptions = {},
): RandomSource {
  const script = scriptSamples(samples)
  const onExhausted: unknown = options.onExhausted ?? 'throw'
  if (onExhausted !== 'throw' && onExhausted !== 'repeat') {
    throw new RangeError(`Unknown onExhausted behavior: ${String(onExhausted)}`)
  }
  if (onExhausted === 'repeat' && script.length === 0) {
    throw new RangeError('A repeating script must contain at least one sample')
  }
  let position = 0
  return Object.freeze({
    next(): number {
      if (position === script.length && onExhausted === 'repeat') {
        position = 0
      }
      const sample = script[position]
      if (sample === undefined) {
        const count = `${script.length} ${script.length === 1 ? 'sample' : 'samples'}`
        throw new Error(`Scripted random source exhausted after ${count}`)
      }
      position += 1
      return sample
    },
  })
}

function scriptSamples(samples: unknown): readonly number[] {
  if (!Array.isArray(samples)) {
    throw new TypeError(`Expected an array of samples, received ${describeType(samples)}`)
  }
  return Array.from(samples, (sample: unknown, index) => {
    if (typeof sample !== 'number') {
      throw new TypeError(`Expected sample ${index} as a number, received ${describeType(sample)}`)
    }
    if (!(sample >= 0 && sample < 1)) {
      throw new RangeError(`Sample ${index} must be in [0, 1), received ${sample}`)
    }
    return sample
  })
}
