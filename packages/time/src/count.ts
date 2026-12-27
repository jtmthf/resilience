/**
 * Whole nanoseconds, held as a number whenever that is exact, because reading a clock often
 * should not allocate a bigint each time. Every quantity has one representation, so `===`
 * and the relational operators compare counts by value.
 */
export type Count = number | bigint

export function toCount(nanoseconds: bigint): Count {
  const count = Number(nanoseconds)
  return Number.isSafeInteger(count) ? count : nanoseconds
}

export function sum(left: Count, right: Count): Count {
  if (typeof left === 'number' && typeof right === 'number') {
    const total = left + right
    if (Number.isSafeInteger(total)) return total
  }
  return toCount(BigInt(left) + BigInt(right))
}

export function difference(left: Count, right: Count): Count {
  if (typeof left === 'number' && typeof right === 'number') {
    const total = left - right
    if (Number.isSafeInteger(total)) return total
  }
  return toCount(BigInt(left) - BigInt(right))
}
