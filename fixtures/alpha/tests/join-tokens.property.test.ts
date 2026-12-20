import { array, assert, property, string } from 'fast-check'
import { describe, it } from 'vitest'
import { joinTokens } from '../src/index.js'

describe('joinTokens properties', () => {
  it('ignores surrounding whitespace and blank tokens', async () => {
    await assert(
      property(array(string({ maxLength: 8 }), { maxLength: 8 }), (tokens) => {
        const padded = tokens.map((token) => ` \t${token}\n `)
        return (
          joinTokens(padded) === joinTokens(tokens) &&
          joinTokens([...tokens, '  \t\n ']) === joinTokens(tokens)
        )
      }),
    )
  })
})
