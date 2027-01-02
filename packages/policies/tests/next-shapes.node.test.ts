import { hasFastProperties } from '@fixture/test-runner/fast-properties'
import { custom, policy, type StepContext, type WorkContext } from '@resiliencejs/policies/next'
import { expect, it } from 'vitest'

const seen: { step?: StepContext; work?: WorkContext } = {}
const list = policy(
  custom((next, context) => {
    seen.step = context
    return next()
  }),
)
const call = () =>
  list
    .wrap((context) => {
      seen.work = context
    })
    .start()

it('gives each call objects with fast properties', () => {
  // The first of a kind can differ from the rest.
  call()
  const started = call()
  for (const value of [started, seen.step, seen.work]) {
    expect(value !== undefined && hasFastProperties(value)).toBe(true)
  }
})
