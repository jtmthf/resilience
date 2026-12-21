/**
 * How to resolve a result that falls between two whole units. Names
 * follow Temporal. Duration results are never negative, so `trunc` matches
 * `floor`.
 */
export type RoundingMode = (typeof ROUNDING_MODES)[number]

export interface RoundingOptions {
  readonly roundingMode: RoundingMode
}

const ROUNDING_MODES = ['floor', 'ceil', 'trunc', 'halfEven'] as const

/**
 * Divides a non-negative numerator by a positive denominator. Exact results
 * need no rounding mode; inexact results throw unless one is given.
 */
export function divideRounding({
  numerator,
  denominator,
  options,
  operation,
  unit = 'nanosecond',
}: {
  numerator: bigint
  denominator: bigint
  options: RoundingOptions | undefined
  operation: string
  unit?: string
}): bigint {
  const mode = roundingMode(options)
  const quotient = numerator / denominator
  const remainder = numerator % denominator
  if (remainder === 0n) {
    return quotient
  }
  switch (mode) {
    case undefined:
      throw new RangeError(
        `${operation} does not produce a whole number of ${unit}s; pass a roundingMode`,
      )
    case 'floor':
    case 'trunc':
      return quotient
    case 'ceil':
      return quotient + 1n
    case 'halfEven': {
      const twice = remainder * 2n
      if (twice === denominator) {
        return quotient % 2n === 0n ? quotient : quotient + 1n
      }
      return twice > denominator ? quotient + 1n : quotient
    }
  }
}

function roundingMode(options: RoundingOptions | null | undefined): RoundingMode | undefined {
  if (options === undefined) {
    return undefined
  }
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('Rounding options must be an object')
  }
  const mode: unknown = options.roundingMode
  if (mode === undefined) {
    return undefined
  }
  if (!isRoundingMode(mode)) {
    throw new RangeError(
      `Unsupported roundingMode ${typeof mode === 'string' ? mode : typeof mode}`,
    )
  }
  return mode
}

function isRoundingMode(value: unknown): value is RoundingMode {
  return ROUNDING_MODES.some((mode) => mode === value)
}
