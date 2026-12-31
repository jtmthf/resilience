import { WaiterLimitError } from '@resiliencejs/admission'
import { ClosedError } from '@resiliencejs/sync'
import { expect, it } from '@fixture/test-runner'
import { Dispatch, type Order } from './rendezvous-example.ts'

/** Records which orders a courier delivered. */
function courier() {
  const delivered: string[] = []
  const deliver = ({ id }: Order) => {
    delivered.push(id)
    return Promise.resolve()
  }
  return { delivered, deliver }
}

it('assigns an order at once only if a courier is free', async () => {
  const dispatch = new Dispatch()
  const { delivered, deliver } = courier()
  expect(dispatch.tryAssign({ id: 'early' })).toBe(false)
  const working = dispatch.work(deliver)
  expect(dispatch.tryAssign({ id: 'first' })).toBe(true)
  expect(dispatch.tryAssign({ id: 'busy' })).toBe(false)
  dispatch.close()
  await working
  expect(delivered).toEqual(['first'])
})

it('confirms an order once a courier has it, and leaves it with a caller that gives up', async () => {
  const dispatch = new Dispatch()
  const { delivered, deliver } = courier()
  const controller = new AbortController()
  const abandoned = dispatch.assign({ id: 'abandoned' }, { signal: controller.signal })
  const assigned = dispatch.assign({ id: 'assigned' })
  await expect(dispatch.assign({ id: 'excess' })).rejects.toBeInstanceOf(WaiterLimitError)
  controller.abort('stopped')
  await expect(abandoned).rejects.toBe('stopped')
  const working = dispatch.work(deliver)
  await assigned
  dispatch.close()
  await working
  expect(delivered).toEqual(['assigned'])
})

it('leaves orders with callers that still wait when it closes', async () => {
  const dispatch = new Dispatch()
  const waiting = dispatch.assign({ id: 'late' })
  dispatch.close()
  await expect(waiting).rejects.toBeInstanceOf(ClosedError)
})
