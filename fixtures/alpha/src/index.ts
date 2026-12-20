import { normalizeToken } from './internal.js'

export function joinTokens(tokens: readonly string[]): string {
  return tokens
    .map(normalizeToken)
    .filter((token) => token.length > 0)
    .join(' ')
}
