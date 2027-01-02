import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { Gate, type GateEvent, type GateOptions } from '../src/index.js'
import { permitOf, rejected } from './permit-of.js'

/** A gate that logs each event as its type, any reason, active and waiting weights. */
function observedGate(
  options: Partial<GateOptions> = {},
  react: (event: GateEvent) => unknown = () => {},
) {
  const log: string[] = []
  const gate = new Gate({
    concurrency: 2,
    ...options,
    onEvent: (event) => {
      const reason = event.type === 'request.rejected' ? ` ${event.reason.kind}` : ''
      log.push(`${event.type}${reason} ${event.activeWeight}/${event.waitingWeight}`)
      return react(event)
    },
  })
  return { gate, log }
}

describe('events of a gate', () => {
  it('report each decision with the state it left', async () => {
    const { gate, log } = observedGate({ maxWaiting: { count: 1 } })
    const owner = permitOf(gate.tryAcquire({ weight: 2 }))
    gate.tryAcquire()
    const waiting = gate.acquire()
    await gate.acquire()
    await gate.acquire({ weight: 3 })
    owner.release()
    permitOf(await waiting).release()
    expect(log).toEqual([
      'request.admitted 2/0',
      'request.rejected capacity 2/0',
      'request.waiting 2/1',
      'request.rejected queue-full 2/1',
      'request.rejected weight-exceeded 2/1',
      'permit.released 1/0',
      'request.admitted 1/0',
      'permit.released 0/0',
    ])
  })

  it('tell an expired wait from an interrupted one', async () => {
    const clock = createVirtualClock()
    const { gate, log } = observedGate({ time: clock })
    permitOf(gate.tryAcquire({ weight: 2 }))
    const controller = new AbortController()
    const expired = gate.acquire({ maxWait: '1s' })
    const interrupted = gate.acquire({ signal: controller.signal })
    clock.advanceBy(Duration.seconds(1))
    controller.abort('stopped')
    expect(await expired).toEqual(rejected('wait-expired'))
    await expect(interrupted).rejects.toBe('stopped')
    expect(log.slice(3)).toEqual(['request.rejected wait-expired 2/1', 'request.interrupted 2/0'])
  })

  it('do not report a release if nobody received the permit', async () => {
    const { gate, log } = observedGate()
    const owner = permitOf(gate.tryAcquire({ weight: 2 }))
    const controller = new AbortController()
    const waiting = gate.acquire({ signal: controller.signal })
    owner.release()
    controller.abort('stopped')
    await expect(waiting).rejects.toBe('stopped')
    expect(log.slice(2)).toEqual(['permit.released 1/0', 'request.interrupted 0/0'])
  })

  it('report a closure before the requests it refused', async () => {
    const { gate, log } = observedGate()
    permitOf(gate.tryAcquire({ weight: 2 }))
    const waits = [gate.acquire(), gate.acquire()]
    gate.close()
    await Promise.all(waits)
    expect(log.slice(3)).toEqual([
      'gate.closed 2/0',
      'request.rejected closed 2/0',
      'request.rejected closed 2/0',
    ])
  })

  it('arrive in order when the observer uses the gate', () => {
    const { gate, log } = observedGate({}, ({ type }) => {
      if (type === 'request.admitted') gate.close()
    })
    permitOf(gate.tryAcquire())
    expect(log).toEqual(['request.admitted 1/0', 'gate.closed 1/0'])
  })

  it('cannot interrupt requests that a closure has ended', async () => {
    const controller = new AbortController()
    const { gate } = observedGate({}, ({ type }) => {
      if (type === 'gate.closed') controller.abort('late')
    })
    permitOf(gate.tryAcquire({ weight: 2 }))
    const waiting = gate.acquire({ signal: controller.signal })
    gate.close()
    expect(await waiting).toEqual(rejected('closed'))
  })

  it.each([
    [
      'throws',
      () => {
        throw new Error('broken observer')
      },
    ],
    ['rejects', () => Promise.reject(new Error('broken observer'))],
  ])('do not affect decisions if the observer %s', async (_name, react) => {
    const { gate, log } = observedGate({}, react)
    const owner = permitOf(gate.tryAcquire({ weight: 2 }))
    const waiting = gate.acquire({ weight: 2 })
    owner.release()
    permitOf(await waiting).release()
    expect(gate.snapshot()).toMatchObject({ active: 0, available: 2 })
    expect(log).toHaveLength(5)
  })

  it('and results cannot be changed by whoever receives them', () => {
    const events: GateEvent[] = []
    const gate = new Gate({ concurrency: 1, onEvent: (event) => events.push(event) })
    const result = gate.tryAcquire({ weight: 2 })
    if (result.kind !== 'rejected') throw new Error('Expected a rejection')
    expect([result, result.reason, events[0]].every((value) => Object.isFrozen(value))).toBe(true)
  })
})
