import { mock } from 'node:test'
import { refreshCustomer } from '../examples/cache-leave.ts'
import { getCustomer } from '../examples/get-customer.ts'
import { outlast } from '../examples/policies.ts'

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

/** Collects what really happened, at the time of the controlled clock. */
class Recorder {
  readonly events: RecordedEvent[] = []
  readonly #open = new Map<string, number>()
  readonly #begun: string[] = []
  readonly #ended: RecordedSpan[] = []
  readonly #startedAt = Date.now()

  get #now(): number {
    return Date.now() - this.#startedAt
  }

  say(text: string): void {
    this.events.push({ at: this.#now, text })
  }

  begin(name: string): void {
    this.#open.set(name, this.#now)
    this.#begun.push(name)
  }

  end(name: string): void {
    const from = this.#open.get(name)
    if (from === undefined) throw new Error(`Nothing named ${name} has begun`)
    this.#open.delete(name)
    this.#ended.push({ name, from, to: this.#now })
  }

  /** In the order in which they began. */
  get spans(): RecordedSpan[] {
    return this.#ended.toSorted(
      (left, right) => this.#begun.indexOf(left.name) - this.#begun.indexOf(right.name),
    )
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
  // The longest pause that the default delay can choose.
  const random = mock.method(Math, 'random', () => 1)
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
    random.mock.restore()
  }
}

const after = (delay: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, delay)
  })

/** Answers requests for customers while the scenario runs. An aborted request stops at once. */
async function withServer(
  {
    answer,
    recorder,
  }: {
    readonly answer: (id: string) => {
      readonly request: string
      readonly delay: number
      readonly name: string
    }
    readonly recorder: Recorder
  },
  scenario: () => Promise<unknown>,
): Promise<void> {
  const server = mock.method(globalThis, 'fetch', (url: string, { signal }: RequestInit) => {
    const id = url.slice(url.lastIndexOf('/') + 1)
    const { request, delay, name } = answer(id)
    recorder.begin(request)
    const { promise, resolve, reject } = Promise.withResolvers<Response>()
    const stop = (): void => {
      clearTimeout(timer)
      recorder.end(request)
      recorder.say(`${request} takes too long. Its signal aborts, and it stops.`)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      recorder.end(request)
      resolve(Response.json({ id, name }))
    }, delay)
    signal?.addEventListener('abort', stop)
    return promise
  })
  try {
    await scenario()
  } finally {
    server.mock.restore()
  }
}

async function recordRetry(): Promise<Recording> {
  const { spans, events } = await underControlledTime(async (recorder) => {
    let tries = 0
    const answer = () => {
      tries += 1
      recorder.say(`Try ${tries} starts.`)
      return { request: `Try ${tries}`, delay: tries === 1 ? 8_000 : 300, name: 'Ada' }
    }
    await withServer({ answer, recorder }, async () => {
      recorder.begin('Caller waits')
      const { name } = await getCustomer('42')
      recorder.end('Caller waits')
      recorder.say(`The caller gets ${name}.`)
    })
  })
  return { description: 'The first try hangs. The second one answers.', spans, events }
}

async function recordLateReport(): Promise<Recording> {
  const { spans, events } = await underControlledTime(async (recorder) => {
    const caller = 'Caller waits'
    const work = 'Work runs'
    recorder.begin(caller)
    const end = await outlast(
      async () => {
        recorder.begin(work)
        recorder.say('The work starts.')
        await after(2_400)
        recorder.end(work)
        return 'Report'
      },
      (text) => {
        recorder.end(caller)
        recorder.say(`The caller hears “${text}”. The work ${recorder.state(work)}.`)
      },
    )
    recorder.say(
      end.status === 'fulfilled'
        ? 'The work ends. It succeeded late.'
        : 'The work ends. It failed.',
    )
  })
  return { description: 'The work takes 2.4 seconds and ignores its signal.', spans, events }
}

async function recordSharedRefresh(): Promise<Recording> {
  const { spans, events } = await underControlledTime(async (recorder) => {
    let requests = 0
    const requestFor = (id: string): string => `Request for ${id}`
    const answer = (id: string) => {
      requests += 1
      const isPopular = id === '42'
      return {
        request: requestFor(id),
        delay: isPopular ? 300 : 200,
        name: isPopular ? 'Ada' : 'Grace',
      }
    }
    const read = async (
      name: string,
      { id, signal }: { id: string; signal: AbortSignal },
    ): Promise<void> => {
      recorder.begin(name)
      const outcome = await refreshCustomer(id, signal).then(
        (customer) => `gets ${customer.name}`,
        (error: unknown) => `leaves, because “${String(error)}”`,
      )
      recorder.end(name)
      recorder.say(`${name} ${outcome}. The request for ${id} ${recorder.state(requestFor(id))}.`)
    }
    await withServer({ answer, recorder }, async () => {
      const leaving = new AbortController()
      const { signal } = new AbortController()
      setTimeout(() => leaving.abort('Page closed'), 100)
      const reads = [
        read('Caller A', { id: '42', signal: leaving.signal }),
        read('Caller B', { id: '42', signal }),
        read('Caller C', { id: '7', signal }),
      ]
      recorder.say(`Three callers ask. Requests sent: ${requests}.`)
      await Promise.all(reads)
    })
  })
  return {
    description: 'Callers A and B want customer 42, and caller C wants customer 7.',
    spans,
    events,
  }
}

export const recordings: Readonly<Record<string, () => Promise<Recording>>> = {
  'retry-slow-read': recordRetry,
  'late-report': recordLateReport,
  'shared-refresh': recordSharedRefresh,
}
