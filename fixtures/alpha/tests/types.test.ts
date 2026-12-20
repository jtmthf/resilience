import { describe, expect, expectTypeOf, it } from 'vitest'
import { joinTokens } from '../src/index.js'

export function rejectedUsage(): void {
  // @ts-expect-error - tokens must be strings
  joinTokens([1, 2, 3])
  // @ts-expect-error - tokens must be passed as a list, not a single string
  joinTokens('not a list')
  // @ts-expect-error - the token list argument is required
  joinTokens()
}

describe('joinTokens type contract', () => {
  it('accepts readonly token lists and returns a string', () => {
    const readonlyTokens = [' HELLO ', 'world'] as const
    expect(joinTokens(readonlyTokens)).toBe('Hello World')
    expectTypeOf(joinTokens).toBeFunction()
    expectTypeOf(joinTokens).parameter(0).toEqualTypeOf<readonly string[]>()
    expectTypeOf(joinTokens).returns.toEqualTypeOf<string>()
  })

  it('rejects unrelated parameter and return types', () => {
    expectTypeOf(joinTokens).parameter(0).not.toEqualTypeOf<number[]>()
    expectTypeOf(joinTokens).returns.not.toEqualTypeOf<number>()
  })
})
