import { describe, expect, expectTypeOf, it } from 'vitest'
import { summarizeTokens } from '../src/index.js'

export function rejectedUsage(): void {
  // @ts-expect-error - tokens must be strings
  summarizeTokens([42])
  // @ts-expect-error - the token list argument is required
  summarizeTokens()
}

describe('summarizeTokens type contract', () => {
  it('accepts readonly token lists and returns a string', () => {
    const readonlyTokens = [' HELLO ', 'world'] as const
    expect(summarizeTokens(readonlyTokens)).toBe('[Hello World]')
    expectTypeOf(summarizeTokens).toBeFunction()
    expectTypeOf(summarizeTokens).parameter(0).toEqualTypeOf<readonly string[]>()
    expectTypeOf(summarizeTokens).returns.toEqualTypeOf<string>()
  })

  it('rejects unrelated parameter and return types', () => {
    expectTypeOf(summarizeTokens).parameter(0).not.toEqualTypeOf<number[]>()
    expectTypeOf(summarizeTokens).returns.not.toEqualTypeOf<number>()
  })
})
