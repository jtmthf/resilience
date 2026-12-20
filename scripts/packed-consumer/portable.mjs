import { joinTokens } from '@fixture/alpha'
import { summarizeTokens } from '@fixture/beta'

export const portableInputs = [
  [' hello ', 'WORLD'],
  [],
  ['', '   '],
  ['  mixed CASE ', 'multi   space', 'tokens'],
]

export function runPortableScenario() {
  return {
    joinTokens: portableInputs.map((tokens) => joinTokens(tokens)),
    summarizeTokens: portableInputs.map((tokens) => summarizeTokens(tokens)),
  }
}
