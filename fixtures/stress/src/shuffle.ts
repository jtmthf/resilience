import type { RandomSource } from '@resiliencejs/schedule'

export function shuffledIndexes(count: number, random: RandomSource): number[] {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError('Count must be a non-negative safe integer')
  }
  const order = Array.from({ length: count }, (_, index) => index)
  for (let index = count - 1; index > 0; index -= 1) {
    const chosen = Math.floor(random.next() * (index + 1))
    const current = order[index]
    const other = order[chosen]
    if (current === undefined || other === undefined) {
      throw new Error('Permutation index out of range')
    }
    order[index] = other
    order[chosen] = current
  }
  return order
}
