# @resiliencejs/sync

Coordinate asynchronous work without adopting execution policies. Synchronization primitives
share ownership, interruption and cleanup rules across every supported host.

Install with `npm install @resiliencejs/sync` and use ESM imports.

## Deferred promises

`Deferred<T>` keeps a native promise separate from the authority to settle it. Consumers
receive only `deferred.promise`; the producer keeps `resolve` and `reject`.

```ts
import { Deferred } from '@resiliencejs/sync'

export interface Reply {
  readonly text: string
}

export interface Channel {
  readonly send: (message: string, onReply: (reply: Reply | Error) => void) => void
}

/**
 * Sends one request over a channel that may deliver more than one reply. The
 * first reply commits the promise; later replies are ignored.
 */
export function request(channel: Channel, message: string): Promise<string> {
  const reply = new Deferred<string>()
  channel.send(message, (outcome) => {
    if (outcome instanceof Error) reply.reject(outcome)
    else reply.resolve(outcome.text)
  })
  return reply.promise
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/deferred-example.ts)
runs on every supported host.

- `resolved` is read-only. It becomes true when the first `resolve` or `reject` commits.
- The first `resolve` or `reject` returns true. Later calls return false and change nothing.
- Resolving with a pending promise commits immediately, even if that promise later rejects.
  The adopted promise's rejection reason becomes this promise's reason.
- The Deferred is not thenable. Await `deferred.promise`, never the Deferred itself.
- There is no cancellation, timer, disposal, retry or caching behavior.
- Rejection reporting stays with the host. If nothing awaits `deferred.promise`, attach a
  rejection handler as you would to any native promise.

## Asynchronous signals

`AsyncSignal` remembers that something is ready. `set()` wakes every waiter and lets later
waits through until `reset()`, so callers that arrive late proceed without polling.

```ts
import { AsyncSignal, type WaitOptions } from '@resiliencejs/sync'

/** Holds requests while a connection is down and lets them all through once it is up. */
export class Connection {
  readonly #online = new AsyncSignal()

  connected(): void {
    this.#online.set()
  }

  disconnected(): void {
    this.#online.reset()
  }

  /** Rejects requests that are still waiting, and any made later. */
  close(): void {
    this.#online.close()
  }

  async request<Result>(send: () => Promise<Result>, options?: WaitOptions): Promise<Result> {
    await this.#online.wait(options)
    return send()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/async-signal-example.ts)
runs on every supported host.

- Repeated sets coalesce. One `reset()` clears them all.
- A waiter that `set()` woke still proceeds if `reset()` follows immediately. By the time it
  resumes, the state it waited for can have changed again.
- `close()` permanently rejects pending and future waits with a `ClosedError`, even if the
  signal was set. Later calls to any method except `wait()` have no effect.
- Declare the signal with `using` to close it at the end of a block. Disposal is repeatable.

A signal is not a queue or a lock. It never counts how often it was set.

### Waking one waiter at a time

With `autoReset`, each indication lets one wait through. `set()` wakes the caller that has waited
longest. If nobody is waiting, the signal stays set until the next wait consumes it.

```ts
import { AsyncSignal, type WaitOptions } from '@resiliencejs/sync'

/** Collects records for workers that each take everything added so far. */
export class Outbox {
  #records: string[] = []
  readonly #added = new AsyncSignal({ autoReset: true })

  add(record: string): void {
    this.#records.push(record)
    this.#added.set()
  }

  /** Lets workers take the records that are left, then rejects them. */
  close(): void {
    this.#added.close()
  }

  async takeBatch(options?: WaitOptions): Promise<readonly string[]> {
    // Another worker can empty the outbox before this one resumes, so check again.
    while (this.#records.length === 0) await this.#added.wait(options)
    const batch = this.#records
    this.#records = []
    return batch
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/auto-reset-example.ts)
runs on every supported host.

- Sets coalesce while the signal is set, so two sets can wake a single caller. Take all the
  available work after each wait, not one item.
- An interrupted wait consumes nothing. `set()` passes over a waiter whose deadline has expired,
  even if its timer is late, and wakes the next one or stays set.
- A wait consumes the indication when its promise fulfills, even before the caller resumes.
  Interrupting it afterwards does not set the signal again, so finish the work or call `set()`.
- `reset()` clears an indication that nobody has consumed. It cannot take back a wake.

## Conditions

Use a `Condition` when callers wait for different changes to shared state. Update the
state first, then notify. No mutex is required. Unlike a signal, a condition forgets
notifications immediately. Here the counter remembers progress for late callers.

```ts
import { Condition, type WaitOptions } from '@resiliencejs/sync'

export class Progress {
  readonly #changed = new Condition()
  #completed = 0

  finishOne(): void {
    this.#completed++
    this.#changed.notifyAll()
  }

  waitFor(count: number, options?: WaitOptions): Promise<void> {
    return this.#changed.waitUntil(() => this.#completed >= count, options)
  }

  close(): void {
    this.#changed.close()
  }
}
```

`wait()` waits for the next notification that selects it. `waitUntil(predicate, options)`
checks immediately and registers synchronously if false. Use a synchronous boolean
predicate without side effects. Async predicates are unsupported. A throwing predicate
rejects only its own wait, and selection continues.

`notifyOne()` wakes the oldest eligible waiter. Plain waits are always eligible, so
selecting a live plain head takes constant time. If deadline timers are late,
each overdue waiter skipped adds one cleanup step. Mixed waits can require one linear scan. `notifyAll()` wakes all currently eligible waiters. A wakeup reserves nothing.
If other consumers can change the state before you resume, recheck before acting.

Both waits accept `WaitOptions`. Calling `close()` or leaving a `using` block rejects
pending and future waits with `ClosedError`.

## Interrupting a wait

Interruptible waits accept `WaitOptions`: an `AbortSignal` as `signal`, a
[cancellation scope](https://github.com/jtmthf/resilience/blob/main/packages/cancellation/README.md)
as `scope`, or both. Give the scope a deadline to limit how long the wait can last.

- The first interruption rejects the wait with its original reason. An expired deadline
  rejects with the scope's `DeadlineExceededError`, even if its timer is late.
- A wait that starts already interrupted rejects even if the signal is set or closed. If both
  sources were cancelled beforehand, the scope's reason is used.
- An interruption ends only that wait. The signal and its other waiters are unaffected.
- A wait stops following its sources as soon as it ends. It never starts a timer, and a wait
  that need not pend subscribes to nothing.
- As with any native promise, handle the rejection of a wait that you stop awaiting.

## Uncontended semaphore permits

Use `run` when a slot is free. It starts work immediately and holds one unit until work
settles. The returned promise preserves the result, synchronous throw or rejection reason.
Use `tryAcquire()` when the slot might be busy. It returns `undefined` immediately on contention.

```ts
import { Semaphore } from '@resiliencejs/sync'

export function createWriter(write: (text: string) => Promise<number>): {
  save(text: string): Promise<number>
  trySave(text: string): Promise<number | undefined>
} {
  const slot = new Semaphore(1)
  return {
    save: (text: string): Promise<number> => slot.run(() => write(text)),
    async trySave(text: string): Promise<number | undefined> {
      using permit = slot.tryAcquire()
      if (!permit) return undefined
      return await write(text)
    },
  }
}
```

In this [tested writer](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/semaphore-example.ts),
`return await` keeps the permit in scope until the write finishes. A second `trySave` skips
the write while the first is pending. Include `ESNext.Disposable` for TypeScript's `using`.

- Capacity must be a positive safe integer. Read `capacity`, `available`, `inUse` and `closed` at any time.
- For explicit ownership, `await semaphore.acquire()` and call `permit.release()` in a
  `finally` block. Only the semaphore can issue permits. The first release returns true
  synchronously and sets `released`. Later releases return false and disposal is harmless.
- `close()` stops admission. `tryAcquire()` throws `ClosedError` and `acquire()` and `run()`
  reject with it. Existing owners keep their permits, even before they resume.
- Waiting, cancellation, weights and resizing are unsupported in this increment.
  When all units are in use, `acquire()` and `run()` reject immediately.
