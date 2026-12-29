interface IntegerRange {
  readonly name: string
  readonly min: number
  readonly max: number
}

/** @throws {TypeError | RangeError} if the value is not a safe integer in the range. */
export function checkInteger(value: number, { name, min, max }: IntegerRange): void {
  if (typeof value !== 'number') throw new TypeError(`${name} must be a number`)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a safe integer from ${min} to ${max}`)
  }
}
