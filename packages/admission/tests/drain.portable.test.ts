import { describe, expect, it } from '@fixture/test-runner'
import { DrainController, Registration } from '../src/index.js'
import { hasEnded } from './has-ended.js'
import { join } from './join.js'

describe('a drain', () => {
  it('finishes once every participant has released', async () => {
    const controller = new DrainController()
    const [first, second] = [join(controller), join(controller)]
    const drained = controller.drain()
    expect(controller.tryRegister()).toEqual({ kind: 'draining' })
    first.release()
    expect(controller.snapshot()).toEqual({ state: 'draining', participants: 1, cycle: 1 })
    expect(await hasEnded(drained)).toBe(false)
    second.release()
    expect(controller.snapshot()).toEqual({ state: 'drained', participants: 0, cycle: 1 })
    expect(await drained).toEqual({ kind: 'drained', cycle: 1 })
  })

  it('finishes at once without participants and keeps refusing them', async () => {
    const controller = new DrainController()
    expect(controller.snapshot()).toEqual({ state: 'open', participants: 0, cycle: 0 })
    const drained = controller.drain()
    expect(controller.snapshot()).toEqual({ state: 'drained', participants: 0, cycle: 1 })
    expect(controller.tryRegister()).toEqual({ kind: 'draining' })
    expect(await drained).toEqual({ kind: 'drained', cycle: 1 })
  })

  it('is shared by everyone who asks for it before the controller is resumed', async () => {
    const controller = new DrainController()
    const worker = join(controller)
    const observers = [controller.drain(), controller.drain()]
    worker.release()
    observers.push(controller.drain())
    const drained = { kind: 'drained', cycle: 1 }
    expect(await Promise.all(observers)).toEqual([drained, drained, drained])
  })

  it('counts each registration once, however often it is released', () => {
    const controller = new DrainController()
    const [first, second] = [join(controller), join(controller)]
    expect(first.released).toBe(false)
    expect([first.release(), first.release()]).toEqual([true, false])
    expect(first.released).toBe(true)
    void controller.drain()
    first[Symbol.dispose]()
    expect(controller.snapshot()).toMatchObject({ state: 'draining', participants: 1 })
    expect(second.release()).toBe(true)
  })

  it('releases a registration at the end of a using block, even if the work fails', async () => {
    const controller = new DrainController()
    const work = async () => {
      using registration = join(controller)
      await Promise.resolve()
      throw new Error(`Failed, released: ${registration.released}`)
    }
    const failed = expect(work()).rejects.toThrow('Failed, released: false')
    const drained = controller.drain()
    await failed
    expect(await drained).toEqual({ kind: 'drained', cycle: 1 })
  })
})

describe('resuming', () => {
  it('ends an unfinished drain as resumed and carries its participants into the next one', async () => {
    const controller = new DrainController()
    const old = join(controller)
    const first = controller.drain()
    expect(controller.resume()).toBe(true)
    expect(controller.snapshot()).toEqual({ state: 'open', participants: 1, cycle: 1 })
    const fresh = join(controller)
    const second = controller.drain()
    fresh.release()
    expect(controller.snapshot()).toEqual({ state: 'draining', participants: 1, cycle: 2 })
    expect(await first).toEqual({ kind: 'resumed', cycle: 1 })
    expect(await hasEnded(second)).toBe(false)
    old.release()
    expect(await second).toEqual({ kind: 'drained', cycle: 2 })
  })

  it('leaves the result of a finished drain alone', async () => {
    const controller = new DrainController()
    const drained = controller.drain()
    controller.resume()
    void controller.drain()
    controller.resume()
    expect(await drained).toEqual({ kind: 'drained', cycle: 1 })
    expect(controller.snapshot()).toEqual({ state: 'open', participants: 0, cycle: 2 })
  })

  it('gives both outcomes of a race to whichever came first', async () => {
    const controller = new DrainController()
    const worker = join(controller)
    const drained = controller.drain()
    worker.release()
    controller.resume()
    const late = join(controller)
    const resumed = controller.drain()
    controller.resume()
    late.release()
    expect(await Promise.all([drained, resumed])).toEqual([
      { kind: 'drained', cycle: 1 },
      { kind: 'resumed', cycle: 2 },
    ])
  })

  it('has no effect on an open controller', () => {
    const controller = new DrainController()
    join(controller)
    expect(controller.resume()).toBe(true)
    expect(controller.snapshot()).toEqual({ state: 'open', participants: 1, cycle: 0 })
  })
})

describe('closing', () => {
  it('lets the participants that are left finish, and refuses others for good', async () => {
    const controller = new DrainController()
    const worker = join(controller)
    controller.close()
    controller.close()
    expect(controller.snapshot()).toEqual({ state: 'closing', participants: 1, cycle: 1 })
    expect(controller.tryRegister()).toEqual({ kind: 'closed' })
    const drained = controller.drain()
    expect(controller.resume()).toBe(false)
    worker.release()
    expect(controller.snapshot()).toEqual({ state: 'closed', participants: 0, cycle: 1 })
    expect(await drained).toEqual({ kind: 'drained', cycle: 1 })
    expect(await controller.drain()).toEqual({ kind: 'drained', cycle: 1 })
  })

  it('makes a drain in progress permanent', async () => {
    const controller = new DrainController()
    const worker = join(controller)
    const drained = controller.drain()
    controller.close()
    expect(controller.resume()).toBe(false)
    expect(await hasEnded(drained)).toBe(false)
    worker.release()
    expect(await drained).toEqual({ kind: 'drained', cycle: 1 })
  })

  it('makes a finished drain permanent', async () => {
    const controller = new DrainController()
    const drained = controller.drain()
    controller.close()
    expect(controller.snapshot()).toEqual({ state: 'closed', participants: 0, cycle: 1 })
    expect(controller.resume()).toBe(false)
    expect(await drained).toEqual({ kind: 'drained', cycle: 1 })
  })

  it('leaves an earlier resumed drain alone', async () => {
    const controller = new DrainController()
    const worker = join(controller)
    const resumed = controller.drain()
    controller.resume()
    controller.close()
    worker.release()
    expect(await resumed).toEqual({ kind: 'resumed', cycle: 1 })
    expect(await controller.drain()).toEqual({ kind: 'drained', cycle: 2 })
  })
})

it('is the only source of registrations', () => {
  expect(() => Reflect.construct(Registration, [Symbol('forged'), () => {}]) as unknown).toThrow(
    TypeError,
  )
})
