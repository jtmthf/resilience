import { expect, it } from '@fixture/test-runner'
import { custom, policy, retry, timeout, type Policy } from '@resiliencejs/policies/next'
import { caught, withVirtualTime } from './virtual-time.js'

const three = retry({ retries: 3, delay: '0s' })

/** Runs the work again at once, as often as it is allowed to and at most this many times. */
const again = (most: number): Policy =>
  custom(async (next, { takeRetry }) => {
    for (let left = most; ; left -= 1) {
      try {
        return await next()
      } catch (error) {
        if (left === 0 || !takeRetry()) throw error
      }
    }
  })

/** Starts a second copy of slow work, if it is allowed to. */
const copying = (time: { sleep: (ms: number, value: undefined) => Promise<undefined> }): Policy =>
  custom(async (next, { takeRetry }) => {
    const first = next()
    const copy = time.sleep(10, undefined).then(() => (takeRetry() ? next() : first))
    return Promise.any([first, copy]).catch(() => first)
  })

async function callsOf(list: Policy, options?: { retry: false }): Promise<number> {
  let calls = 0
  await caught(
    list.run(() => {
      calls += 1
      throw new Error('down')
    }, options),
  )
  return calls
}

it.each<[string, { list: Policy; calls: number }]>([
  ['the step takes some and retry the rest', { list: policy(three, again(1)), calls: 4 }],
  ['the step takes them all', { list: policy(three, again(9)), calls: 4 }],
  ['two steps share them', { list: policy(three, again(1), again(1)), calls: 4 }],
  [
    'other pieces are in between',
    { list: policy(three, timeout('1s'), policy(again(9))), calls: 4 },
  ],
  ['there are none', { list: policy(retry({ retries: 0 }), again(9)), calls: 1 }],
  ['there is no retry', { list: again(9), calls: 10 }],
  ['the step is around the retry', { list: policy(again(1), three), calls: 8 }],
  ['a retry is inside another', { list: policy(three, three), calls: 16 }],
  [
    'the nearest retry counts',
    { list: policy(three, retry({ retries: 1, delay: '0s' }), again(9)), calls: 8 },
  ],
])('limits the extra calls of everything inside a retry when %s', async (_, { list, calls }) => {
  // Each call has an allowance of its own, even while another one runs.
  expect(await Promise.all([callsOf(list), callsOf(list)])).toEqual([calls, calls])
  expect(await callsOf(list, { retry: false })).toBe(1)
})

it('counts copies that run at the same time', () =>
  withVirtualTime(async (time) => {
    const starts: number[] = []
    const list = policy(retry({ retries: 2, delay: '100ms' }), copying(time))
    const error = caught(
      list.run(async () => {
        starts.push(time.now())
        await time.sleep(50, undefined)
        throw new Error('down')
      }),
    )
    await time.advance(1_000)
    await error
    expect(starts).toEqual([0, 10, 160])
  }))

it('allows nothing more once the call is cancelled or must not repeat', async () => {
  const answers: boolean[] = []
  const controller = new AbortController()
  const asking = custom(async (next, { preventRetry, takeRetry }) => {
    answers.push(takeRetry())
    if (answers.length === 3) preventRetry()
    else if (answers.length === 1) controller.abort()
    answers.push(takeRetry())
    return next()
  })
  await caught(asking.run(() => 1, { signal: controller.signal }))
  await asking.run(() => 1)
  expect(answers).toEqual([true, false, true, false])
})

it('leaves a retry to others that a step asks for after it has ended', () =>
  withVirtualTime(async (time) => {
    let calls = 0
    const answers: boolean[] = []
    const tooLate = custom((next, { takeRetry }) => {
      void time.sleep(20, undefined).then(() => answers.push(takeRetry()))
      return next()
    })
    const error = caught(
      policy(retry({ retries: 3, delay: '40ms' }), tooLate).run(() => {
        calls += 1
        throw new Error('down')
      }),
    )
    await time.advance(1_000)
    await error
    expect(calls).toBe(4)
    expect(answers).toEqual([false, false, false, false])
  }))
