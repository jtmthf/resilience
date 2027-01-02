import { describe, expect, it } from '@fixture/test-runner'
import { DrainController, type DrainEvent } from '../src/index.js'
import { join } from './join.js'
import { lateScope } from './late-clock.js'

/** A controller whose events read like `drain.started draining 1/1`, with participants and cycle. */
function observedController(react: (event: DrainEvent) => unknown = () => {}) {
  const log: string[] = []
  const controller = new DrainController({
    onEvent: (event) => {
      const { type, state, participants, cycle } = event
      log.push(`${type} ${state} ${participants}/${cycle}`)
      return react(event)
    },
  })
  return { controller, log }
}

describe('the events of a drain controller', () => {
  it('report each transition with the state it left', () => {
    const { controller, log } = observedController()
    const worker = join(controller)
    void controller.drain()
    void controller.drain()
    controller.tryRegister()
    controller.resume()
    controller.resume()
    void controller.drain()
    worker.release()
    worker.release()
    controller.close()
    controller.close()
    expect(log).toEqual([
      'participant.registered open 1/0',
      'drain.started draining 1/1',
      'controller.resumed open 1/1',
      'drain.started draining 1/2',
      'participant.released drained 0/2',
      'drain.completed drained 0/2',
      'controller.closed closed 0/2',
    ])
  })

  it('report closure of an open controller as the start of its last drain', () => {
    const { controller, log } = observedController()
    controller.close()
    expect(log).toEqual([
      'controller.closed closed 0/1',
      'drain.started closed 0/1',
      'drain.completed closed 0/1',
    ])
  })

  it('arrive in order when the observer uses the controller, which cannot change a result', async () => {
    const { controller, log } = observedController(({ type }) => {
      if (type === 'participant.released') controller.resume()
    })
    const worker = join(controller)
    const drained = controller.drain()
    worker.release()
    expect(log.slice(2)).toEqual([
      'participant.released drained 0/1',
      'drain.completed drained 0/1',
      'controller.resumed open 0/1',
    ])
    expect(await drained).toEqual({ kind: 'drained', cycle: 1 })
  })

  it('arrive in order when a listener of an overdue deadline uses the controller', () => {
    const { controller, log } = observedController()
    const worker = join(controller)
    const { scope, expire } = lateScope()
    scope.signal.addEventListener('abort', () => controller.resume())
    controller.drain({ scope }).catch(() => {})
    expire()
    worker.release()
    expect(log.slice(2)).toEqual([
      'participant.released drained 0/1',
      'drain.completed drained 0/1',
      'controller.resumed open 0/1',
    ])
  })

  it('cannot interrupt a wait whose drain has ended', async () => {
    const abort = new AbortController()
    const { controller } = observedController(({ type }) => {
      if (type === 'drain.completed') abort.abort('late')
    })
    const worker = join(controller)
    const drained = controller.drain({ signal: abort.signal })
    worker.release()
    expect(await drained).toEqual({ kind: 'drained', cycle: 1 })
  })

  it.each(['close', 'register'] as const)(
    'cannot interrupt such a wait either when the listener of an overdue deadline calls %s',
    async (change) => {
      const abort = new AbortController()
      const { controller, log } = observedController(({ type }) => {
        if (type === 'drain.completed' || type === 'controller.resumed') abort.abort('late')
      })
      const { scope, expire } = lateScope()
      scope.signal.addEventListener('abort', () => {
        if (change === 'close') controller.close()
        else controller.tryRegister()
      })
      const worker = join(controller)
      controller.drain({ scope }).catch(() => {})
      const wait = controller.drain({ signal: abort.signal })
      expire()
      if (change === 'close') worker.release()
      else controller.resume()
      expect((await wait).kind).toBe(change === 'close' ? 'drained' : 'resumed')
      expect(log.at(-1)).toMatch(change === 'close' ? /^controller.closed/ : /^participant.reg/)
    },
  )

  it.each([
    [
      'throws',
      () => {
        throw new Error('broken observer')
      },
    ],
    ['rejects', () => Promise.reject(new Error('broken observer'))],
  ])('are unaffected by an observer that %s', async (_name, react) => {
    const { controller, log } = observedController(react)
    const worker = join(controller)
    const drained = controller.drain()
    worker.release()
    expect(await drained).toEqual({ kind: 'drained', cycle: 1 })
    expect(log).toHaveLength(4)
  })

  it('cannot be changed by the observer', () => {
    const events: DrainEvent[] = []
    const controller = new DrainController({ onEvent: (event) => events.push(event) })
    join(controller)
    expect(events.map((event) => Object.isFrozen(event))).toEqual([true])
  })
})

it('refuses an observer that is not a function', () => {
  const onEvent = 'log' as unknown as () => void
  expect(() => new DrainController({ onEvent })).toThrow(TypeError)
})
