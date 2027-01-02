import { custom, policy, timeout, type Policy } from '@resiliencejs/policies/next'

const passOn = custom((next) => next())

/** Ways to put the same pieces into a list, which must not change what they do. */
export const inOrders: readonly (readonly [string, (...pieces: Policy[]) => Policy])[] = [
  ['directly', (...pieces) => policy(...pieces)],
  ['in nested policies', (...pieces) => policy(...pieces.map((piece) => policy(piece)))],
  [
    'between other pieces',
    (...pieces) => policy(passOn, ...pieces.flatMap((piece) => [piece, timeout('1h'), passOn])),
  ],
]
