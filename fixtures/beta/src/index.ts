import { joinTokens } from '@fixture/alpha'
import { enclose } from './internal.js'

export function summarizeTokens(tokens: readonly string[]): string {
  const joined = joinTokens(tokens)
  return joined.length === 0 ? '(none)' : enclose(joined)
}
