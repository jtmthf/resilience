import { array, assert, constantFrom, nat, property, record } from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { KeyedMutex } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { microtasks } from './microtasks.js'

const KEYS = ['a', 'b', 'c'] as const
type Key = (typeof KEYS)[number]

it('loses no update to any key, whatever fails or is interrupted, while one key is stuck', async () => {
  const caller = record({
    key: constantFrom(...KEYS),
    arrival: nat(4),
    work: nat(6),
    interruptedAfter: nat(24),
    kind: constantFrom('signal', 'scope'),
    fails: constantFrom(false, false, true),
  })
  await assert(
    property(array(caller, { minLength: 2, maxLength: 20 }), async (callers) => {
      const mutex = new KeyedMutex<string>()
      const stuck = mutex.tryAcquire('stuck')
      const failure = new Error('failed')
      const started: number[] = []
      const written = new Map<Key, readonly number[]>()
      const expected = new Map<Key, readonly number[]>()
      const waits: Promise<unknown>[] = []
      for (const [index, step] of callers.entries()) {
        const { key, arrival, work, interruptedAfter, kind, fails } = step
        await microtasks(arrival)
        const { options, interrupt } = interruption(kind)
        const update = async () => {
          started.push(index)
          const before = written.get(key) ?? []
          await microtasks(work)
          if (fails) throw failure
          written.set(key, [...before, index])
        }
        waits.push(
          mutex.runExclusive(key, update, options).then(
            () => expected.set(key, [...(expected.get(key) ?? []), index]),
            (reason: unknown) =>
              expect(reason).toBe(started.includes(index) ? failure : 'interrupted'),
          ),
          microtasks(interruptedAfter).then(() => interrupt('interrupted')),
        )
      }
      await Promise.all(waits)
      expect(written).toEqual(expected)
      for (const key of KEYS) {
        const order = started.filter((index) => callers[index]?.key === key)
        expect(order).toEqual(order.toSorted((left, right) => left - right))
      }
      expect(mutex.size).toBe(1)
      expect(stuck?.release()).toBe(true)
      expect(mutex.size).toBe(0)
    }),
  )
})
