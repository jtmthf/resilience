import { describe, expect, it } from 'vitest'
import { joinTokens } from '../src/index.js'

describe('joinTokens', () => {
  it('joins normalized tokens with single spaces', () => {
    expect(joinTokens(['  hello ', 'WORLD'])).toBe('Hello World')
  })

  it('returns an empty string when every token is blank', () => {
    expect(joinTokens(['', '   ', '\t'])).toBe('')
  })
})
