/** An exact non-negative rational number. */
export interface Rational {
  readonly numerator: bigint
  readonly denominator: bigint
}

const NUMBER_TEXT = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/

/**
 * Reads a finite, non-negative number by its shortest round-trip decimal
 * representation, so `0.1` is exactly one tenth rather than the nearest binary
 * fraction. ECMAScript specifies that representation, so every host agrees.
 */
export function decimalValue(value: number): Rational {
  const match = NUMBER_TEXT.exec(String(value))
  if (match === null) {
    throw new RangeError(`Expected a finite non-negative number, received ${String(value)}`)
  }
  const [, integer = '', fraction = '', exponentText = '0'] = match
  const exponent = Number.parseInt(exponentText, 10) - fraction.length
  const digits = BigInt(integer + fraction)
  return exponent >= 0
    ? { numerator: digits * 10n ** BigInt(exponent), denominator: 1n }
    : { numerator: digits, denominator: 10n ** BigInt(-exponent) }
}
