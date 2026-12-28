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

A signal is not a queue or a lock. It neither counts how often it was set nor limits how many
waiters proceed.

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
