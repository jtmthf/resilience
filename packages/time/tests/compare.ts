export function compareBigInts(left: bigint, right: bigint): -1 | 0 | 1 {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}
