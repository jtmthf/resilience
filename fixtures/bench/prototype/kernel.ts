// Throwaway experiment. The plan represents deadline(retry(timeout(work))).
export type Variant = 'A' | 'B' | 'C'
export interface Plan {
  attempts: number
  backoff: number
  deadline: number
  timeout: number
}
export const single: Plan = { attempts: 3, backoff: 0, deadline: Infinity, timeout: Infinity }
export const nested: Plan = { ...single, deadline: 5000, timeout: 1000 }
export class Expired extends Error {}
export type Reply<T, E> = { ok: true; value: T } | { ok: false; error: E | Expired }
export function expired(): Reply<never, never> {
  return { ok: false, error: new Expired() }
}
export type Request = { kind: 'invoke'; until: number } | { kind: 'wait'; until: number }
type Step<T, E> = IteratorResult<Request, Reply<T, E>>
type Driver<T, E> = Iterator<Request, Reply<T, E>, Reply<T, E>>
export function retryable<T, E>(reply: Reply<T, E>, remaining: number) {
  return !reply.ok && !(reply.error instanceof Expired) && remaining > 0
}
export function limit(plan: Plan, now: number) {
  return Math.min(plan.deadline, now + plan.timeout)
}
export function start(plan: Plan, now: number) {
  return { ...plan, deadline: now + plan.deadline }
}

// A frame holds the program counter across each adapter round trip.
class Machine<T, E> implements Driver<T, E> {
  private readonly plan: Plan
  private readonly now: () => number
  private remaining: number
  private waiting = false
  private child: Driver<T, E> | undefined
  constructor(plan: Plan, now: () => number) {
    this.plan = plan
    this.now = now
    this.remaining = plan.attempts
  }
  next(reply?: Reply<T, E>): Step<T, E> {
    if (this.child && reply) {
      const child = this.child.next(reply)
      if (!child.done) return child
      this.child = undefined
      // The timeout frame passes through the adapter outcome.
    }
    const at = this.now()
    if (at >= this.plan.deadline) return { done: true, value: expired() }
    if (reply && !this.waiting) {
      if (!retryable(reply, this.remaining)) return { done: true, value: reply }
      if (this.plan.backoff > 0) {
        this.waiting = true
        return {
          done: false,
          value: { kind: 'wait', until: Math.min(at + this.plan.backoff, this.plan.deadline) },
        }
      }
    }
    this.waiting = false
    this.remaining--
    if (this.plan.timeout === Infinity)
      return { done: false, value: { kind: 'invoke', until: this.plan.deadline } }
    this.child = new Timeout(limit(this.plan, at))
    return this.child.next()
  }
}

class Timeout<T, E> implements Driver<T, E> {
  private readonly until: number
  constructor(until: number) {
    this.until = until
  }
  next(reply?: Reply<T, E>): Step<T, E> {
    return reply
      ? { done: true, value: reply }
      : { done: false, value: { kind: 'invoke', until: this.until } }
  }
}
function* timeout<T, E>(until: number): Generator<Request, Reply<T, E>, Reply<T, E>> {
  return yield { kind: 'invoke', until }
}

// B uses the same instructions and clock reads, with a suspended local loop.
function* generate<T, E>(
  plan: Plan,
  now: () => number,
): Generator<Request, Reply<T, E>, Reply<T, E>> {
  let at = now()
  for (let remaining = plan.attempts - 1; at < plan.deadline; remaining--) {
    const reply =
      plan.timeout === Infinity
        ? yield { kind: 'invoke', until: plan.deadline }
        : yield* timeout<T, E>(limit(plan, at))
    at = now()
    if (at >= plan.deadline) break
    if (!retryable(reply, remaining)) return reply
    if (plan.backoff > 0) {
      yield { kind: 'wait', until: Math.min(at + plan.backoff, plan.deadline) }
      at = now()
    }
  }
  return expired()
}
export function driver<T, E>(
  variant: 'A' | 'B',
  options: { plan: Plan; now: () => number },
): Driver<T, E> {
  return variant === 'A'
    ? new Machine(options.plan, options.now)
    : generate(options.plan, options.now)
}

// The reservation outlives the caller when a transport ignores cancellation.
// Only models operations that disallow overlap.
export class Attempts {
  outstanding = false
  calls = 0
  reserve() {
    if (this.outstanding) return undefined
    this.calls++
    this.outstanding = true
    let live = true
    return () => {
      if (live) {
        live = false
        this.outstanding = false
      }
    }
  }
}
