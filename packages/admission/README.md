# @resiliencejs/admission

Pass values from producers to consumers with explicit ownership. Queues work without execution
policies and behave the same on every supported host.

Install with `npm install @resiliencejs/admission @resiliencejs/sync @resiliencejs/cancellation` and use
ESM imports.

## Queues

`Queue<T>` gives each value to exactly one consumer. Values leave in the order they were enqueued,
and waiting consumers are served in the order they arrived.

```ts
import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Mail {
  readonly to: string
  readonly text: string
}

/** Accepts mail and lets workers send it one at a time, oldest first. */
export class Outbox {
  readonly #mail: Queue<Mail>

  /** `save` receives the mail that nobody will send after {@link abandon}. */
  constructor(save: (mail: Mail) => void | Promise<void>) {
    this.#mail = new Queue<Mail>({
      onDiscard: save,
      onEvent: (event) => {
        if (event.type === 'discard.failed') console.error('Lost mail', event.error)
      },
    })
  }

  /** Mail that no worker has taken yet. */
  get unsent(): number {
    return this.#mail.snapshot().buffered
  }

  /** Accepts the mail unless the caller was already interrupted or the outbox was closed. */
  async submit(mail: Mail, options?: WaitOptions): Promise<void> {
    await this.#mail.enqueue(mail, options)
  }

  /**
   * Sends mail until the outbox is closed and empty. Interrupting one worker
   * leaves the rest of the mail to the others.
   */
  async work(send: (mail: Mail) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const mail of this.#mail.items(options)) await send(mail)
  }

  /** Refuses new mail. Workers finish once they have sent the rest. */
  close(): void {
    this.#mail.close()
  }

  /** Stops workers after the mail they are sending and saves the rest. */
  abandon(): void {
    this.#mail.dispose()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/queue-example.ts)
runs on every supported host.

- `tryEnqueue(value)` and `tryDequeue()` act at once. `tryDequeue()` returns
  `{ kind: 'item', value }`, `{ kind: 'empty' }` or, once no value can follow, `{ kind: 'closed' }`.
  A queued `undefined` or `null` is never mistaken for an empty queue.
- `dequeue()` waits for a value and resolves to the same `{ kind: 'item', value }`. Values pass
  through unchanged, even promises.
- Without a [capacity](#bounding-a-queue), a queue accepts every value and `enqueue()` never waits. Unlike
  `tryEnqueue()`, it refuses a value from a caller that was already interrupted.
- Nobody overtakes a waiting consumer. An abort listener that calls `tryDequeue()` while the queue is
  passing a value on sees `empty` if earlier consumers still wait.

Give the constructor a type argument, as in `new Queue<Mail>()`, or annotate the parameter of
`onDiscard`. Nothing else says what an empty queue will hold.

### Bounding a queue

Set a `capacity` to limit what the queue holds when producers are faster than consumers.

```ts
import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Upload {
  readonly name: string
  readonly bytes: Uint8Array
}

export interface UploadLimits {
  readonly maxUploads: number
  readonly maxBytes: number
}

/** Holds uploads in memory until they are stored, within limits on their number and total size. */
export class UploadBuffer {
  readonly #uploads: Queue<Upload>

  constructor({ maxUploads, maxBytes }: UploadLimits) {
    this.#uploads = new Queue<Upload>({
      capacity: { count: maxUploads, weight: maxBytes },
      // A weight is at least 1, even for an empty file.
      weight: ({ bytes }) => Math.max(1, bytes.length),
      // Each waiting sender holds one more upload in memory.
      waiters: { producers: 2 },
    })
  }

  /** Waits for space, so that senders slow down to the pace of storage. Rejects if too many already wait. */
  async add(upload: Upload, options?: WaitOptions): Promise<void> {
    await this.#uploads.enqueue(upload, options)
  }

  /** Accepts the upload only if there is space now. */
  offer(upload: Upload): boolean {
    return this.#uploads.tryEnqueue(upload).kind === 'accepted'
  }

  /** Stores uploads until the buffer is closed and empty. */
  async store(save: (upload: Upload) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const upload of this.#uploads.items(options)) await save(upload)
  }

  /** Refuses new uploads, including those of waiting senders. */
  close(): void {
    this.#uploads.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/bounded-queue-example.ts)
runs on every supported host.

| Option              | Limit                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `capacity.count`    | Values in the queue. Zero [holds none](#handing-values-over-directly)                                                     |
| `capacity.weight`   | What those values weigh together                                                                                          |
| `waiters.producers` | Producers waiting for space. Defaults to `capacity.count`. Required if that is zero or absent, invalid without a capacity |
| `waiters.consumers` | Consumers and iterators waiting for a value. Unlimited by default                                                         |

- `weight(value)` returns a positive safe integer. It is called once per enqueue. Values weigh 1 without it.
- When a value does not fit, `enqueue()` waits and `tryEnqueue()` returns `{ kind: 'full' }`. The producer
  owns the value until the queue accepts it.
- Producers are served in arrival order. A light value waits behind a heavy one that arrived earlier, and
  `tryEnqueue()` reports `full` while anyone waits.
- A value heavier than `capacity.weight` could never fit, so both calls refuse it at once with a `RangeError`.
- Every waiting producer holds a value too. Up to `capacity.count` plus `waiters.producers` values can be
  in memory.
- One caller too many is refused with a `WaiterLimitError`. The limits apply only to callers that would have
  to wait. With `producers: 0`, `enqueue()` never waits.

### Handing values over directly

With a `capacity` of `{ count: 0 }`, the queue never owns a value. `enqueue()` resolves once a consumer has
taken the value, so a producer knows that somebody else is responsible for it.

```ts
import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Order {
  readonly id: string
}

/** Hands orders straight to couriers. An order never waits here without someone being responsible for it. */
export class Dispatch {
  readonly #orders = new Queue<Order>({
    capacity: { count: 0 },
    // How many callers may wait for a courier.
    waiters: { producers: 2 },
  })

  /** Resolves once a courier has the order. If it rejects, none has, and the caller can assign it elsewhere. */
  async assign(order: Order, options?: WaitOptions): Promise<void> {
    await this.#orders.enqueue(order, options)
  }

  /** Assigns the order only if a courier is free now. */
  tryAssign(order: Order): boolean {
    return this.#orders.tryEnqueue(order).kind === 'accepted'
  }

  /** Delivers one order after another until the dispatch closes. */
  async work(deliver: (order: Order) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const order of this.#orders.items(options)) await deliver(order)
  }

  /** Refuses new orders, including those of waiting callers. */
  close(): void {
    this.#orders.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/rendezvous-example.ts)
runs on every supported host.

- Either side waits for the other. Both are served in the order they started to wait, and both calls succeed at
  the same moment.
- `tryEnqueue()` returns `{ kind: 'full' }` unless a consumer waits. `tryDequeue()` returns `{ kind: 'empty' }`
  unless a producer waits.
- Set `waiters.producers`, which has no default here. With `producers: 0`, `enqueue()` succeeds only if a
  consumer waits.
- An interruption before the handoff leaves the value with its producer. One that comes later changes
  nothing for either side.
- A consumer owns the value even if it fails to process it. The producer is not told.
- Closing leaves every value with its producer. There is nothing to deliver or to pass to `onDiscard`.
- `capacity.weight` is invalid, because nothing is held. The `weight` function has no effect on capacity.
- Abort listeners, clocks and observers that use the queue during a handoff find no peer, even if one waits.
  Their `tryEnqueue()` reports `full` and their `tryDequeue()` reports `empty`. Their `enqueue()` or `dequeue()`
  has to wait, so it needs a place within the limits. It is served right after the handoff if a peer still
  waits for it, and can be ahead of the call that ran the listener if that call has yet to start waiting.

Without a capacity, a queue is the opposite. It accepts every value and never makes a producer wait.

### Iterating

`for await (const value of queue)` dequeues a value for each turn. Use `queue.items(options)` for a
loop that a signal or scope can interrupt.

- The loop ends once the queue is closed and has no values left.
- It throws the original reason if a wait is interrupted, and a `ClosedError` if the queue is disposed,
  so discarded values are not mistaken for finished work.
- Each loop is one consumer. Leaving or interrupting it affects neither the queue nor other consumers.
  The loop owns the value of the turn it leaves.
- Calling `return()` on an iterator yourself ends its pending `next()` calls as `done`. They take no
  value.

### Closing and disposing

|                   | `close()`                                       | `dispose()` or the end of a `using` block |
| ----------------- | ----------------------------------------------- | ----------------------------------------- |
| New values        | Refused with a `ClosedError`                    | Refused with a `ClosedError`              |
| Waiting producers | Rejected with a `ClosedError`                   | Rejected with a `ClosedError`             |
| Buffered values   | Still delivered                                 | Passed to `onDiscard`                     |
| `dequeue()`       | Rejects with a `ClosedError` once none are left | Rejects with a `ClosedError`              |
| `for await`       | Ends once none are left                         | Throws a `ClosedError`                    |

`tryEnqueue()` throws the error and `enqueue()` rejects with it. The producer then keeps the value, which
is never passed to `onDiscard`.
Repeated calls have no effect. You can dispose a closed queue to stop waiting for its consumers, which
does nothing if no values are left.

`onDiscard(value, reason)` receives each discarded value once, oldest first, and owns it from then on.
The reason is `'disposed'`. The handler runs after the queue has let go of every value and ended every
wait. `dispose()` does not wait for a promise that it returns. If the handler throws or its promise
rejects, `onEvent` receives a `discard.failed` event with the `error`, and the other values are still
passed on. Without `onEvent`, the failure is ignored. Without `onDiscard`, the values are dropped.

### Interrupting a caller

`enqueue()` and `dequeue()` accept `WaitOptions` and follow the
[rules shared by all waits](https://github.com/jtmthf/resilience/blob/main/packages/sync/README.md#interrupting-a-wait).

- A producer owns its value until the queue accepts it. If `enqueue()` rejects, the producer still does.
- An interrupted producer gives up its place. If its value was heavy, those behind it can now fit.
- Whichever comes first ends a wait, an interruption or closing the queue. A deadline comes first if it had
  passed when the queue closed, even if its timer is late. So does whatever its listeners interrupt.
- An interrupted `dequeue()` takes nothing. The value goes to the next consumer or stays in the queue,
  even if a deadline has passed whose timer is late.
- A consumer owns the value once its promise fulfills. Interrupting it afterwards, even before it
  resumes, does not return the value. Finish with the value or enqueue it again, which puts it last.

### Observing a queue

`snapshot()` returns the state at that moment: how many values are `buffered`, their `bufferedWeight`, how
many `waitingProducers` and `waitingConsumers` there are and whether the queue is `closed`. Read
`queue.closed` for the last alone.

Pass `onEvent` to follow each transition. Without it, the queue creates no events.

```ts
const queue = new Queue<Mail>({
  onEvent: ({ type, buffered }) => console.log(type, buffered),
})
```

| Event                  | When                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `item.enqueued`        | The queue, or a consumer directly, accepted a value                                                                           |
| `item.dequeued`        | A consumer received a value. If it was the last of a closed queue, the other waits have ended                                 |
| `item.discarded`       | Disposal gave up a value, before `onDiscard` receives it                                                                      |
| `producer.waiting`     | An `enqueue()` found no space or consumer and started to wait                                                                 |
| `producer.interrupted` | An interruption or a failing clock ended the wait of a producer                                                               |
| `producer.closed`      | Closure or disposal ended the wait of a producer                                                                              |
| `producer.refused`     | An `enqueue()` would have waited, but too many producers already did                                                          |
| `consumer.waiting`     | A `dequeue()` or iterator found no value and started to wait                                                                  |
| `consumer.interrupted` | An interruption, a failing clock or leaving an iterator ended a wait                                                          |
| `consumer.closed`      | Closure or disposal ended a wait                                                                                              |
| `consumer.refused`     | A consumer would have waited, but too many already did                                                                        |
| `queue.closed`         | `close()` took effect and ended the waits that no value can reach. Not sent if a deadline's listener disposed the queue first |
| `queue.disposed`       | `dispose()` took effect, whether or not the queue was closed                                                                  |
| `discard.failed`       | `onDiscard` threw or rejected with `error`                                                                                    |

Each event carries the state that the transition left, but not the value. A value for a waiting
consumer is reported as enqueued and then dequeued. That of a waiting producer is reported as enqueued
once the queue accepts it. A queue without a buffer reports both at once, with nothing buffered. The observer runs synchronously and can use the
queue. Events that it causes arrive after it returns. Whatever it throws or rejects with is ignored.
