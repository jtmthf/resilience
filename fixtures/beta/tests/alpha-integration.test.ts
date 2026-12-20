import { joinTokens } from '@fixture/alpha'
import { describe, expect, it } from 'vitest'
import { summarizeTokens } from '../src/index.js'

describe('@fixture/beta across the @fixture/alpha dependency boundary', () => {
  it('uses the prerequisite public package entry', () => {
    expect(joinTokens(['  delta ', 'GAMMA'])).toBe('Delta Gamma')
  })

  it('encloses the prerequisite result in its own summary', () => {
    expect(summarizeTokens(['  delta ', 'GAMMA'])).toBe('[Delta Gamma]')
  })
})
