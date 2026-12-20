import { describe, expect, it } from 'vitest'
import { summarizeTokens } from '../src/index.js'

describe('summarizeTokens', () => {
  it('returns the empty marker when every token is blank', () => {
    expect(summarizeTokens(['', '   '])).toBe('(none)')
  })
})
