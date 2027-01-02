import { History, type Attempt, type Settings, type Physical } from './reservation.ts'
import { Effect, Result } from 'effect'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Policy, Step, Outcome } from './composition.ts'

type Native<F> = { wrap: (next: () => F) => F }
type Layer<T, E, F> = Policy<T, E> | Native<F>
type Async<T> = Promise<Outcome<T, unknown>>
type Program<T, E, R> = Effect.Effect<Outcome<T, E>, never, R>
type Options<T, E, F> = Settings<T, E> & { layers: readonly Layer<T, E, F>[] }
const timeout = { kind: 'timeout' } as const

function start<T, E, F>(options: Options<T, E, F>, now: () => number) {
  const history = new History(options)
  const view = history.view()
  const started = now()
  function open(policy: Policy<T, E>, rest: readonly Layer<T, E, F>[]) {
    const transparent = rest.every((layer) => 'open' in layer && layer.transparent)
    return policy.open({ started, now, history: view, transparent })
  }
  return { history, open, view }
}
async function wait(until: number, signal: AbortSignal) {
  while (performance.now() < until) {
    try {
      await sleep(Math.ceil(until - performance.now()), undefined, { signal })
    } catch (error) {
      signal.throwIfAborted()
      throw error
    }
  }
}
function draining<T>(history: History<T, unknown>, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      remove()
      reject(signal.reason)
    }
    const remove = history.listen(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    })
    if (history.live) signal.addEventListener('abort', cancel, { once: true })
  })
}

// Race the caller's wait, but always allow the leaf to record real settlement.
async function scoped<T>(parent: AbortSignal, run: (signal: AbortSignal) => Async<T>): Async<T> {
  parent.throwIfAborted()
  const controller = new AbortController()
  const stopped = Promise.withResolvers<never>()
  const stop = () => {
    controller.abort(parent.reason)
    stopped.reject(parent.reason)
  }
  parent.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([run(controller.signal), stopped.promise])
  } finally {
    parent.removeEventListener('abort', stop)
    controller.abort()
  }
}
async function bounded<T>(
  scope: { until: number; parent: AbortSignal },
  run: (signal: AbortSignal) => Async<T>,
): Async<T> {
  const { until, parent } = scope
  if (performance.now() >= until) return timeout
  parent.throwIfAborted()
  const control = new AbortController()
  const end = Promise.withResolvers<typeof timeout>()
  let timer: NodeJS.Timeout | undefined
  function wake() {
    const left = until - performance.now()
    if (left <= 0) {
      end.resolve(timeout)
      control.abort(timeout)
    } else timer = setTimeout(wake, Math.min(2147483647, Math.ceil(left)))
  }
  const cancel = () => {
    end.reject(parent.reason)
    control.abort(parent.reason)
  }
  parent.addEventListener('abort', cancel, { once: true })
  try {
    wake()
    if (control.signal.aborted) return timeout
    const result = await Promise.race([run(control.signal), end.promise])
    return performance.now() >= until ? timeout : result
  } finally {
    clearTimeout(timer)
    parent.removeEventListener('abort', cancel)
    control.abort(timeout)
  }
}
export function composedPromise<T>(
  options: Options<T, unknown, Async<T>> & { signal?: AbortSignal },
  work: (attempt: Attempt<T, unknown>, signal: AbortSignal) => Promise<T>,
) {
  const { history, open, view } = start(options, () => performance.now())
  type Layers = typeof options.layers
  async function leaf(signal: AbortSignal, until: number): Async<T> {
    const ticket = history.reserve()
    if (ticket.kind === 'blocked') return ticket
    if (signal.aborted) {
      ticket.withdraw()
      signal.throwIfAborted()
    }
    if (performance.now() >= until) {
      ticket.withdraw()
      return timeout
    }
    let result: Physical<T, unknown>
    try {
      result = { kind: 'success', value: await work(ticket.attempt, signal) }
    } catch (error) {
      result = { kind: 'failure', error }
    }
    ticket.complete(result)
    return result
  }
  async function execute(layers: Layers, scope: { signal: AbortSignal; until: number }): Async<T> {
    const { signal, until } = scope
    if (performance.now() >= until) return timeout
    signal.throwIfAborted()
    const [policy, ...rest] = layers
    if (!policy) return leaf(signal, until)
    if ('wrap' in policy)
      return scoped(signal, (child) => policy.wrap(() => execute(rest, { signal: child, until })))
    let step = open(policy, rest)
    for (;;) {
      signal.throwIfAborted()
      if (performance.now() >= until) return timeout
      switch (step.kind) {
        case 'done':
          return step.outcome
        case 'next': {
          const path = step.through ? [...step.through, ...rest] : rest
          const due = step.until ?? Infinity
          const result =
            due >= until
              ? await execute(path, scope)
              : await bounded({ until: due, parent: signal }, (local) =>
                  execute(path, { signal: local, until: due }),
                )
          signal.throwIfAborted()
          step = step.resume(result)
          break
        }
        case 'parallel':
          step = step.resume(await Promise.all([execute(rest, scope), execute(rest, scope)]))
          break
        case 'wait':
          await wait(step.until, signal)
          step = step.resume()
          break
        case 'drain':
          await draining(history, signal)
          step = step.resume()
          break
      }
    }
  }
  const run = (signal: AbortSignal) => execute(options.layers, { signal, until: Infinity })
  function unlinked() {
    const controller = new AbortController()
    return run(controller.signal).finally(() => {
      controller.abort(timeout)
    })
  }
  const outcome = options.signal ? scoped(options.signal, run) : unlinked()
  return { history: view, outcome }
}

export function composedEffect<T, E, R>(
  options: Options<T, E, Program<T, E, R>>,
  work: (attempt: Attempt<T, E>) => Effect.Effect<T, E, R>,
): Program<T, E, R> {
  return Effect.clockWith((clock) => {
    const now = () => Number(clock.monotonicTimeNanosUnsafe()) / 1e6
    const { history, open } = start(options, now)
    type Layers = typeof options.layers
    function leaf(until: number): Program<T, E, R> {
      return Effect.suspend((): Program<T, E, R> => {
        const ticket = history.reserve()
        if (ticket.kind === 'blocked') return Effect.succeed(ticket)
        let invoked = false
        if (now() >= until) {
          ticket.withdraw()
          return Effect.succeed(timeout)
        }
        const run = Effect.suspend(() => {
          invoked = true
          return work(ticket.attempt)
        })
        return Effect.ensuring(
          Effect.map(Effect.result(run), (r): Physical<T, E> => {
            const reply: Physical<T, E> = Result.isSuccess(r)
              ? { kind: 'success', value: r.success }
              : { kind: 'failure', error: r.failure }
            ticket.complete(reply)
            return reply
          }),
          Effect.sync(() => {
            if (invoked) ticket.complete()
            else ticket.withdraw()
          }),
        )
      })
    }
    function within(until: number, run: Program<T, E, R>): Program<T, E, R> {
      const left = until - now()
      if (left <= 0) return Effect.succeed(timeout)
      return Effect.map(
        Effect.timeoutOrElse(run, {
          duration: Math.ceil(left),
          orElse: () => Effect.succeed(timeout),
        }),
        (result) => (now() >= until ? timeout : result),
      )
    }
    function execute(layers: Layers, until = Infinity): Program<T, E, R> {
      return Effect.suspend((): Program<T, E, R> => {
        if (now() >= until) return Effect.succeed(timeout)
        const [policy, ...rest] = layers
        if (!policy) return leaf(until)
        if ('wrap' in policy) {
          let active = true
          return Effect.ensuring(
            policy.wrap(() =>
              Effect.suspend(() => (active ? execute(rest, until) : Effect.interrupt)),
            ),
            Effect.sync(() => {
              active = false
            }),
          )
        }
        return Effect.gen(function* () {
          let step: Step<T, E> = open(policy, rest)
          for (;;) {
            if (now() >= until) return timeout
            switch (step.kind) {
              case 'done':
                return step.outcome
              case 'next': {
                const due = step.until ?? Infinity
                const next = execute(
                  step.through ? [...step.through, ...rest] : rest,
                  Math.min(due, until),
                )
                const result: Outcome<T, E> = yield* due >= until ? next : within(due, next)
                step = step.resume(result)
                break
              }
              case 'parallel': {
                const pair: Outcome<T, E>[] = yield* Effect.all(
                  [execute(rest, until), execute(rest, until)],
                  { concurrency: 'unbounded' },
                )
                step = step.resume(pair)
                break
              }
              case 'wait':
                while (now() < step.until) yield* Effect.sleep(Math.ceil(step.until - now()))
                step = step.resume()
                break
              case 'drain':
                yield* Effect.callback<void>((resume) => {
                  const remove = history.listen(() => resume(Effect.void))
                  return Effect.sync(remove)
                })
                step = step.resume()
                break
            }
          }
        })
      })
    }
    return execute(options.layers)
  })
}
