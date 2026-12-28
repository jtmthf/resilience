import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope } from '@resiliencejs/cancellation'
import { AsyncSignal, ClosedError } from '../src/index.js'

const action = oneof(
  { weight: 4, arbitrary: record({ type: constantFrom('wait', 'abort', 'cancel'), key: nat(3) }) },
  { weight: 3, arbitrary: record({ type: constantFrom('set', 'reset') }) },
  { weight: 1, arbitrary: record({ type: constantFrom('close') }) },
)

/** What a wait on one signal and scope pair is expected to report. */
interface Expected {
  readonly key: number
  outcome: string
}

describe('AsyncSignal properties', () => {
  it('ends every wait with the first of a set, a closure and its own interruptions', async () => {
    await assert(
      property(array(action, { maxLength: 40 }), async (actions) => {
        const ready = new AsyncSignal()
        const sources = Array.from({ length: 4 }, () => ({
          controller: new AbortController(),
          scope: createCancellationScope(),
        }))
        const interrupted = new Map<number, string>()
        const expected: Expected[] = []
        const actual: Promise<string>[] = []
        let state = 'pending'
        const settle = (outcome: string, key?: number) => {
          for (const wait of expected) {
            if (wait.outcome === 'pending' && (key === undefined || wait.key === key)) {
              wait.outcome = outcome
            }
          }
        }

        for (const step of actions) {
          if ('key' in step) {
            const { type, key } = step
            const source = sources[key]
            if (source === undefined) throw new Error('Expected a source for every key')
            if (type === 'wait') {
              const { controller, scope } = source
              const wait = ready.wait({ signal: controller.signal, scope })
              expected.push({ key, outcome: interrupted.get(key) ?? state })
              actual.push(
                wait.then(
                  () => 'ready',
                  (reason: unknown) => (reason instanceof ClosedError ? 'closed' : String(reason)),
                ),
              )
              continue
            }
            if (type === 'abort') source.controller.abort('abort')
            else source.scope.cancel('cancel')
            settle(type, key)
            // A wait that starts after both reports the scope.
            if (type === 'cancel' || !interrupted.has(key)) interrupted.set(key, type)
          } else if (step.type === 'close') {
            ready.close()
            settle('closed')
            state = 'closed'
          } else {
            ready[step.type === 'set' ? 'set' : 'reset']()
            if (state === 'closed') continue
            if (step.type === 'set') settle('ready')
            state = step.type === 'set' ? 'ready' : 'pending'
          }
        }

        // Closing ends whatever is left, which also proves that it was still pending.
        ready.close()
        settle('closed')
        expect(await Promise.all(actual)).toEqual(expected.map(({ outcome }) => outcome))
      }),
    )
  })
})
