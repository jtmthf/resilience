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
