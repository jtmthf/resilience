# @resiliencejs/admission

Pass values from producers to consumers with explicit ownership. Queues work without execution
policies and behave the same on every supported host.

Install with `npm install @resiliencejs/admission @resiliencejs/sync` and use ESM imports.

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

/** Accepts mail at any time and lets workers send it one at a time, oldest first. */
export class Outbox {
  readonly #mail = new Queue<Mail>()

  /** Mail that no worker has taken yet. */
  get unsent(): number {
    return this.#mail.snapshot().buffered
  }

  /** Accepts the mail unless the caller was already interrupted. */
  async submit(mail: Mail, options?: WaitOptions): Promise<void> {
    await this.#mail.enqueue(mail, options)
  }

  /** Sends mail until interrupted. Mail that a worker has taken is still sent. */
  async work(send: (mail: Mail) => Promise<void>, options: WaitOptions): Promise<never> {
    for (;;) {
      const { value } = await this.#mail.dequeue(options)
      await send(value)
    }
  }

  /** Takes what is left without waiting, for example to save it at shutdown. */
  takeUnsent(): readonly Mail[] {
    const mail: Mail[] = []
    for (let next = this.#mail.tryDequeue(); next.kind === 'item'; next = this.#mail.tryDequeue()) {
      mail.push(next.value)
    }
    return mail
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/queue-example.ts)
runs on every supported host.

- `tryEnqueue(value)` and `tryDequeue()` act at once. `tryDequeue()` returns
  `{ kind: 'item', value }` or `{ kind: 'empty' }`, so a queued `undefined` or `null` is never
  mistaken for an empty queue.
- `dequeue()` waits for a value and resolves to the same `{ kind: 'item', value }`. Values pass
  through unchanged, even promises.
- The queue is unbounded, so `enqueue()` never waits. Unlike `tryEnqueue()`, it refuses a value from a
  caller that was already interrupted.
- Nobody overtakes a waiting consumer. An abort listener that calls `tryDequeue()` while the queue is
  passing a value on sees `empty` if earlier consumers still wait.

Give the constructor a type argument, as in `new Queue<Mail>()`. Nothing else says what an empty queue
will hold.

### Interrupting a caller

`enqueue()` and `dequeue()` accept `WaitOptions` and follow the
[rules shared by all waits](https://github.com/jtmthf/resilience/blob/main/packages/sync/README.md#interrupting-a-wait).

- A producer owns its value until the queue accepts it. If `enqueue()` rejects, the producer still does.
- An interrupted `dequeue()` takes nothing. The value goes to the next consumer or stays in the queue,
  even if a deadline has passed whose timer is late.
- A consumer owns the value once its promise fulfills. Interrupting it afterwards, even before it
  resumes, does not return the value. Finish with the value or enqueue it again, which puts it last.

### Observing a queue

`snapshot()` returns the counts at that moment: `buffered` values and `waitingConsumers`.

Pass `onEvent` to follow each transition. Without it, the queue creates no events.

```ts
const queue = new Queue<Mail>({
  onEvent: ({ type, buffered }) => console.log(type, buffered),
})
```

| Event                  | When                                                     |
| ---------------------- | -------------------------------------------------------- |
| `item.enqueued`        | The queue accepted a value                               |
| `item.dequeued`        | A consumer received a value                              |
| `consumer.waiting`     | A `dequeue()` found no value and started to wait         |
| `consumer.interrupted` | An interruption ended a wait. Refused calls never waited |

Each event carries the counts that the transition left, but not the value. A value for a waiting
consumer is reported as enqueued and then dequeued. The observer runs synchronously and can use the
queue. Events that it causes arrive after it returns. Whatever it throws or rejects with is ignored.
