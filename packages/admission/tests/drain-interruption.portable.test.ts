import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import type { WaitOptions } from '@resiliencejs/sync'
import { describe, expect, it } from '@fixture/test-runner'
import { DrainController, type DrainResult } from '../src/index.js'
import { join } from './join.js'
import { lateScope } from './late-clock.js'

const reasonOf = (wait: Promise<DrainResult>) =>
  wait.then(
    ({ kind, cycle }) => `${kind} ${cycle}`,
    (reason: unknown) => reason,
  )

function interruption(kind: 'signal' | 'scope'): {
  readonly options: WaitOptions
  readonly interrupt: (reason: unknown) => void
} {
  if (kind === 'signal') {
    const controller = new AbortController()
    return {
      options: { signal: controller.signal },
      interrupt: (reason) => controller.abort(reason),
    }
  }
  const scope = createCancellationScope()
  return { options: { scope }, interrupt: (reason) => scope.cancel(reason) }
}

describe('an interrupted wait for a drain', () => {
  it.each(['signal', 'scope'] as const)(
    'ends by its %s without releasing anyone or ending the other waits',
    async (kind) => {
      const controller = new DrainController()
      const worker = join(controller)
      const { options, interrupt } = interruption(kind)
      const interrupted = reasonOf(controller.drain(options))
      const other = controller.drain()
      interrupt('stopped')
      expect(await interrupted).toBe('stopped')
      expect(controller.snapshot()).toEqual({ state: 'draining', participants: 1, cycle: 1 })
      expect(worker.released).toBe(false)
      worker.release()
      expect(await other).toEqual({ kind: 'drained', cycle: 1 })
    },
  )

  it.each(['signal', 'scope'] as const)(
    'begins the drain even if its %s was interrupted before',
    async (kind) => {
      const controller = new DrainController()
      const worker = join(controller)
      const { options, interrupt } = interruption(kind)
      interrupt('stopped')
      expect(await reasonOf(controller.drain(options))).toBe('stopped')
      expect(controller.tryRegister()).toEqual({ kind: 'draining' })
      worker.release()
      expect(await reasonOf(controller.drain(options))).toBe('stopped')
      expect(await controller.drain()).toEqual({ kind: 'drained', cycle: 1 })
    },
  )

  it('keeps a result that came before the interruption', async () => {
    const controller = new DrainController()
    const worker = join(controller)
    const { options, interrupt } = interruption('signal')
    const wait = reasonOf(controller.drain(options))
    worker.release()
    interrupt('late')
    expect(await wait).toBe('drained 1')
  })

  it.each(['release', 'resume'] as const)(
    'reports a deadline that expired before %s even if its timer is late',
    async (ending) => {
      const controller = new DrainController()
      const worker = join(controller)
      const { scope, expire } = lateScope()
      const overdue = reasonOf(controller.drain({ scope }))
      const other = reasonOf(controller.drain())
      expire()
      if (ending === 'release') worker.release()
      else controller.resume()
      expect(await overdue).toBeInstanceOf(DeadlineExceededError)
      expect(await other).toBe(ending === 'release' ? 'drained 1' : 'resumed 1')
    },
  )
})

describe('a listener of an overdue deadline', () => {
  it('can resume while the last release ends the drain, which stays drained', async () => {
    const controller = new DrainController()
    const worker = join(controller)
    const { scope, expire } = lateScope()
    const later: Promise<unknown>[] = []
    scope.signal.addEventListener('abort', () => {
      later.push(reasonOf(controller.drain()))
      controller.resume()
      join(controller)
      later.push(reasonOf(controller.drain()))
      controller.resume()
    })
    const overdue = reasonOf(controller.drain({ scope }))
    const other = reasonOf(controller.drain())
    expire()
    worker.release()
    expect(controller.snapshot()).toEqual({ state: 'open', participants: 1, cycle: 2 })
    expect(await overdue).toBeInstanceOf(DeadlineExceededError)
    expect(await other).toBe('drained 1')
    expect(await Promise.all(later)).toEqual(['drained 1', 'resumed 2'])
  })

  it('can release the last participant while resuming, which stays resumed', async () => {
    const controller = new DrainController()
    const worker = join(controller)
    const { scope, expire } = lateScope()
    const later: Promise<unknown>[] = []
    scope.signal.addEventListener('abort', () => {
      worker.release()
      later.push(reasonOf(controller.drain()))
      controller.close()
    })
    const overdue = reasonOf(controller.drain({ scope }))
    const other = reasonOf(controller.drain())
    expire()
    controller.resume()
    expect(controller.snapshot()).toEqual({ state: 'closed', participants: 0, cycle: 2 })
    expect(await overdue).toBeInstanceOf(DeadlineExceededError)
    expect(await other).toBe('resumed 1')
    expect(await Promise.all(later)).toEqual(['drained 2'])
  })
})

it.each(['close', 'drain'] as const)(
  'tells whoever resumes if an abort listener or event handler calls %s meanwhile',
  (change) => {
    const { scope, expire } = lateScope()
    const listened = new DrainController()
    join(listened)
    scope.signal.addEventListener('abort', () => void listened[change]())
    listened.drain({ scope }).catch(() => {})
    expire()
    expect(listened.resume()).toBe(false)

    const handled: DrainController = new DrainController({
      onEvent: ({ type }) => {
        if (type === 'controller.resumed') void handled[change]()
      },
    })
    void handled.drain()
    expect(handled.resume()).toBe(false)
  },
)

it('ends only the wait whose clock fails', async () => {
  const controller = new DrainController()
  const worker = join(controller)
  let fails = false
  const { scope } = lateScope(() => {
    if (fails) throw new Error('clock failed')
  })
  const failed = reasonOf(controller.drain({ scope }))
  const other = reasonOf(controller.drain())
  fails = true
  expect(worker.release()).toBe(true)
  expect(await failed).toEqual(new Error('clock failed'))
  expect(await other).toBe('drained 1')
})

it('rejects invalid options, although the drain begins', async () => {
  const controller = new DrainController()
  const options = { signal: 'stop' } as unknown as WaitOptions
  expect(await reasonOf(controller.drain(options))).toBeInstanceOf(TypeError)
  expect(controller.snapshot()).toMatchObject({ state: 'drained' })
})
