import { mock } from 'node:test'
import type { Customer } from '../examples/customer.ts'
import { CustomerCache } from '../examples/customer-cache.ts'
import { lateRead } from '../examples/late-read.ts'

export interface RecordedEvent {
  /** Milliseconds from the start of the recording. */
  readonly at: number
  readonly text: string
}

/** One thing that took time, such as a request or a wait. */
export interface RecordedSpan {
  readonly name: string
  readonly from: number
  readonly to: number
}

/** What one run of an example did. The page draws it and writes it out from the same record. */
export interface Recording {
  readonly description: string
  readonly spans: readonly RecordedSpan[]
  readonly events: readonly RecordedEvent[]
}

const ada: Customer = { id: '42', name: 'Ada' }

/** Collects what really happened, at the time of the controlled clock. */
class Recorder {
  readonly events: RecordedEvent[] = []
  readonly #open = new Map<string, number>()
  readonly spans: RecordedSpan[] = []
  readonly #startedAt = Date.now()

  get #now(): number {
    return Date.now() - this.#startedAt
  }

  say(text: string): void {
    this.events.push({ at: this.#now, text })
  }

  begin(name: string): void {
    this.#open.set(name, this.#now)
  }

  end(name: string): void {
    const from = this.#open.get(name)
    if (from === undefined) throw new Error(`Nothing named ${name} has begun`)
    this.#open.delete(name)
    this.spans.push({ name, from, to: this.#now })
  }

  /** Whether something is still going on, as the recording has seen it. */
  state(name: string): string {
    return this.#open.has(name) ? 'is still running' : 'has stopped'
  }
}

/** Runs a scenario on mocked timers, one millisecond at a time. */
async function underControlledTime(
  scenario: (recorder: Recorder) => Promise<unknown>,
): Promise<Recorder> {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const recorder = new Recorder()
    let isOver = false
    const run = scenario(recorder).finally(() => {
      isOver = true
    })
    for (let elapsed = 0; !isOver; elapsed++) {
      if (elapsed > 10_000) throw new Error('The scenario did not end within ten seconds')
      // Everything that waits for a promise runs before the next timer.
      await new Promise(setImmediate)
      if (!isOver) mock.timers.tick(1)
    }
    await run
    return recorder
  } finally {
    mock.timers.reset()
  }
}

const after = (delay: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, delay)
  })

async function recordLateRead(): Promise<Recording> {
  const { spans, events } = await underControlledTime(async (recorder) => {
    const caller = 'Caller waits'
    const request = 'Request runs'
    recorder.begin(caller)
    const end = await lateRead(
      async (_id, signal) => {
        recorder.begin(request)
        recorder.say('The request starts.')
        signal.addEventListener('abort', () =>
          recorder.say(`The signal aborts with a ${signal.reason.name}.`),
        )
        await after(2_400)
        recorder.end(request)
        return ada
      },
      (answer) => {
        recorder.end(caller)
        const text = typeof answer === 'string' ? answer : answer.name
        recorder.say(`The caller gets “${text}”. The request ${recorder.state(request)}.`)
      },
    )
    recorder.say(
      end.status === 'fulfilled'
        ? `The request ends. It succeeded late, with ${end.value.name}.`
        : 'The request ends. It failed.',
    )
  })
  return {
    description: 'The client takes 2.4 seconds to answer and ignores its signal.',
    spans,
    events,
  }
}

async function recordSharedRefresh(): Promise<Recording> {
  const { spans, events } = await underControlledTime(async (recorder) => {
    let requests = 0
    const cache = new CustomerCache(async (id) => {
      requests += 1
      const request = `Request for ${id} runs`
      recorder.begin(request)
      await after(id === '42' ? 300 : 200)
      recorder.end(request)
      return { id, name: id === '42' ? 'Ada' : 'Grace' }
    })
    const read = async (
      name: string,
      { id, signal }: { id: string; signal?: AbortSignal },
    ): Promise<void> => {
      const span = `${name} waits`
      recorder.begin(span)
      const outcome = await cache.get(id, { signal }).then(
        (customer) => `gets ${customer.name}`,
        (error: unknown) => `leaves with its own reason, “${String(error)}”`,
      )
      recorder.end(span)
      recorder.say(
        `${name} ${outcome}. The request for ${id} ${recorder.state(`Request for ${id} runs`)}.`,
      )
    }
    const leaving = new AbortController()
    setTimeout(() => leaving.abort('Page closed'), 100)
    const reads = [
      read('Read A', { id: '42', signal: leaving.signal }),
      read('Read B', { id: '42' }),
      read('Read C', { id: '7' }),
    ]
    recorder.say(`Three reads have started. Requests sent: ${requests}.`)
    await Promise.all(reads)
    recorder.say(`All reads are over. Requests sent: ${requests}.`)
  })
  return {
    description:
      'Reads A and B want customer 42, and read C wants customer 7. They start together. Read A is cancelled after 100 ms.',
    spans,
    events,
  }
}

export const recordings: Readonly<Record<string, () => Promise<Recording>>> = {
  'late-read': recordLateRead,
  'shared-refresh': recordSharedRefresh,
}
