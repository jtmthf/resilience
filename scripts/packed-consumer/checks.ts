import { joinTokens } from '@fixture/alpha'
import { summarizeTokens } from '@fixture/beta'

const joined: string = joinTokens([' hello ', 'WORLD'])
const summarized: string = summarizeTokens([' hello ', 'WORLD'])

const joinSignature: (tokens: readonly string[]) => string = joinTokens
const summarizeSignature: (tokens: readonly string[]) => string = summarizeTokens

// @ts-expect-error joinTokens requires a readonly string array
joinTokens('alpha')
// @ts-expect-error summarizeTokens requires a readonly string array
summarizeTokens(42)

// @ts-expect-error internal modules are not declared in package exports
type AlphaInternal = typeof import('@fixture/alpha/internal')
// @ts-expect-error source files are not declared in package exports
type AlphaSource = typeof import('@fixture/alpha/src/internal.ts')
// @ts-expect-error bundled files are not reachable without an export
type AlphaDist = typeof import('@fixture/alpha/dist/index.js')
// @ts-expect-error internal modules are not declared in package exports
type BetaInternal = typeof import('@fixture/beta/internal')
// @ts-expect-error source files are not declared in package exports
type BetaSource = typeof import('@fixture/beta/src/internal.ts')
// @ts-expect-error bundled files are not reachable without an export
type BetaDist = typeof import('@fixture/beta/dist/index.js')

export type ConsumerChecks = [
  typeof joined,
  typeof summarized,
  typeof joinSignature,
  typeof summarizeSignature,
  AlphaInternal,
  AlphaSource,
  AlphaDist,
  BetaInternal,
  BetaSource,
  BetaDist,
]
