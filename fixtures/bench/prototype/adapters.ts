import { Effect, Result } from 'effect'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  driver,
  expired,
  Expired,
  limit,
  retryable,
  start,
  type Plan,
  type Reply,
  type Variant,
} from './kernel.ts'

type Options = { variant: Variant; plan: Plan }
const clock = () => performance.now()
async function call<T>(
  work: (signal: AbortSignal) => Promise<T>,
  options: { until: number; signal?: AbortSignal | undefined },
): Promise<Reply<T, unknown>> {
  const { until, signal } = options
  signal?.throwIfAborted()
  if (clock() >= until) return expired()
  const control = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const interrupt = () => control.abort(signal?.reason)
  signal?.addEventListener('abort', interrupt, { once: true })
  try {
    const result = work(control.signal)
    const value =
      until === Infinity && !signal
        ? await result
        : await Promise.race([
            result,
            new Promise<never>((_, reject) => {
              const stop = () => {
                reject(control.signal.reason)
              }
              if (control.signal.aborted) stop()
              else control.signal.addEventListener('abort', stop, { once: true })
              if (until !== Infinity) {
                const wake = () => {
                  const left = until - clock()
                  if (left <= 0) control.abort(new Expired())
                  else timer = setTimeout(wake, Math.ceil(left))
                }
                wake()
              }
            }),
          ])
    return clock() >= until ? expired() : { ok: true, value }
  } catch (error) {
    return clock() >= until ? expired() : { ok: false, error }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', interrupt)
  }
}

async function waitUntil(until: number, signal?: AbortSignal) {
  let left = until - clock()
  while (left > 0) {
    try {
      await sleep(Math.ceil(left), undefined, { signal })
    } catch (error) {
      signal?.throwIfAborted()
      throw error
    }
    left = until - clock()
  }
}

export async function promiseRun<T>(
  options: Options & { signal?: AbortSignal },
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const { variant, signal } = options
  const plan = start(options.plan, clock())
  let reply: Reply<T, unknown>
  if (variant === 'C') {
    for (let left = plan.attempts - 1; ; left--) {
      reply = await call(work, { until: limit(plan, clock()), signal })
      signal?.throwIfAborted()
      if (!retryable(reply, left)) break
      if (plan.backoff) await waitUntil(Math.min(clock() + plan.backoff, plan.deadline), signal)
    }
  } else {
    const machine = driver<T, unknown>(variant, { plan, now: clock })
    let step = machine.next()
    while (!step.done) {
      const request = step.value
      if (request.kind === 'wait') {
        await waitUntil(request.until, signal)
        step = machine.next()
      } else {
        reply = await call(work, { until: request.until, signal })
        signal?.throwIfAborted()
        step = machine.next(reply)
      }
    }
    reply = step.value
  }
  if (!reply.ok) throw reply.error
  return reply.value
}

export function effectRun<T, E, R>(options: Options, work: Effect.Effect<T, E, R>) {
  return Effect.clockWith((service) => {
    const now = () => Number(service.monotonicTimeNanosUnsafe()) / 1e6
    const plan = start(options.plan, now())
    function* wait(until: number) {
      let left = until - now()
      while (left > 0) {
        yield* Effect.sleep(Math.ceil(left))
        left = until - now()
      }
    }
    function invoke(until: number) {
      const duration = until - now()
      if (duration <= 0) return Effect.succeed<Reply<T, E>>(expired())
      const timed =
        duration === Infinity
          ? work
          : Effect.timeoutOrElse(work, {
              duration: Math.ceil(duration),
              orElse: () => Effect.fail(new Expired()),
            })
      return Effect.map(Effect.result(timed), (r): Reply<T, E> => {
        if (now() >= until) return expired()
        return Result.isSuccess(r)
          ? { ok: true, value: r.success }
          : { ok: false, error: r.failure }
      })
    }
    return Effect.gen(function* () {
      let reply: Reply<T, E>
      if (options.variant === 'C') {
        for (let left = plan.attempts - 1; ; left--) {
          reply = yield* invoke(limit(plan, now()))
          if (!retryable(reply, left)) break
          if (plan.backoff) yield* wait(Math.min(now() + plan.backoff, plan.deadline))
        }
      } else {
        const machine = driver<T, E>(options.variant, { plan, now })
        let step = machine.next()
        while (!step.done) {
          const request = step.value
          if (request.kind === 'wait') {
            yield* wait(request.until)
            step = machine.next()
          } else {
            reply = yield* invoke(request.until)
            step = machine.next(reply)
          }
        }
        reply = step.value
      }
      if (!reply.ok) return yield* Effect.fail(reply.error)
      return reply.value
    })
  })
}
