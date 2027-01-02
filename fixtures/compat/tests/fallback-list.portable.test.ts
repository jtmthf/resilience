import { expect, it } from '@fixture/test-runner'
import { TimeoutError } from '@resiliencejs/policies/next'
import { customerLookup } from './fallback-list-example.ts'

it('returns a customer or null and preserves errors other than a timeout', async () => {
  const absent = new TimeoutError()
  const broken = new Error('offline')
  const find = customerLookup(async (id) => {
    if (id === 'slow') throw absent
    if (id === 'offline') throw broken
    return { id, name: 'Ada' }
  })
  expect(await find('7')).toEqual({ id: '7', name: 'Ada' })
  expect(await find('slow')).toBe(null)
  expect(await find('offline').catch((error: unknown) => error)).toBe(broken)
})
