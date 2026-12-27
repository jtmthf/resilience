import { describe, expect, it } from '@fixture/test-runner'
import {
  CancellationError,
  DeadlineExceededError,
  ResilienceError,
  ScopeDisposedError,
} from '../src/index.js'

const leaves = [CancellationError, DeadlineExceededError, ScopeDisposedError]

/**
 * What another installed copy defines. It shares no classes with this copy, so
 * the identifiers are spelled out to keep them stable between releases.
 */
class ForeignResilienceError extends Error {
  get [Symbol.for('@resiliencejs/ResilienceError')](): true {
    return true
  }
}
class ForeignDeadlineExceededError extends ForeignResilienceError {
  readonly code = 'ERR_DEADLINE_EXCEEDED'
  get [Symbol.for('@resiliencejs/DeadlineExceededError')](): true {
    return true
  }
}

describe('error guards', () => {
  it('match their own error and the common base, but no sibling', () => {
    for (const Leaf of leaves) {
      const error = new Leaf()
      expect(error).toBeInstanceOf(ResilienceError)
      expect(ResilienceError.is(error)).toBe(true)
      expect(leaves.filter((guard) => guard.is(error))).toEqual([Leaf])
    }
  })

  it('work when detached from their class', () => {
    const errors = [new CancellationError(), new DeadlineExceededError(), new Error('other')]
    expect(errors.filter(DeadlineExceededError.is)).toEqual([errors[1]])
    expect(errors.filter(ResilienceError.is)).toEqual(errors.slice(0, 2))
  })

  it('match errors that specialize a guarded error', () => {
    class RequestDeadlineError extends DeadlineExceededError {}
    const error = new RequestDeadlineError()
    expect(DeadlineExceededError.is(error)).toBe(true)
    expect(ResilienceError.is(error)).toBe(true)
    expect(CancellationError.is(error)).toBe(false)
  })

  it('match compatible errors from another package copy', () => {
    const error = new ForeignDeadlineExceededError()
    expect(error).not.toBeInstanceOf(ResilienceError)
    expect(DeadlineExceededError.is(error)).toBe(true)
    expect(ResilienceError.is(error)).toBe(true)
    expect(CancellationError.is(error)).toBe(false)
    expect(ScopeDisposedError.is(error)).toBe(false)
  })

  it('match only the family of a foreign error this copy does not know', () => {
    const error = new ForeignResilienceError()
    expect(ResilienceError.is(error)).toBe(true)
    expect(leaves.some((guard) => guard.is(error))).toBe(false)
  })

  it('reject unrelated values, including lookalikes', () => {
    const lookalike = Object.assign(new Error('deadline'), {
      name: 'DeadlineExceededError',
      code: 'ERR_DEADLINE_EXCEEDED',
    })
    const values = [
      undefined,
      null,
      false,
      0,
      '',
      'ERR_DEADLINE_EXCEEDED',
      Symbol('error'),
      {},
      () => {},
      new Error('other'),
      new DOMException('timed out', 'TimeoutError'),
      { name: 'DeadlineExceededError', code: 'ERR_DEADLINE_EXCEEDED' },
      lookalike,
    ]
    for (const guard of [ResilienceError, ...leaves]) {
      expect(values.filter((value) => guard.is(value))).toEqual([])
    }
  })

  it('leave no identifiers among the own properties of an error', () => {
    expect(Object.getOwnPropertySymbols(new DeadlineExceededError())).toEqual([])
  })
})
