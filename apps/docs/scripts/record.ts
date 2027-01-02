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
    this.spans.push({ name, from, to: this.#now })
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
    const { end } = await lateRead(async (_id, signal) => {
      recorder.begin(request)
      recorder.say('The request starts.')
      signal.addEventListener('abort', () => {
        recorder.end(caller)
        recorder.say(
          `The caller gets a ${signal.reason.name} and the signal aborts. This client ignores the signal, so the request keeps running.`,
        )
      })
      await after(2_400)
      recorder.end(request)
      return ada
    })
    recorder.say(
      end.status === 'fulfilled'
        ? `The request stops. It succeeded late, with ${end.value.name}.`
        : 'The request stops. It failed.',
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
    const cache = new CustomerCache(async () => {
      requests += 1
      recorder.begin('Request runs')
      recorder.say('The first read starts a request. The second one joins it.')
      await after(300)
      recorder.end('Request runs')
      return ada
    })
    const wait = async (name: string, signal?: AbortSignal): Promise<string> => {
      recorder.begin(name)
      try {
        return `gets ${(await cache.get('42', { signal })).name}`
      } catch (error) {
        return `leaves with its own reason, “${String(error)}”`
      } finally {
        recorder.end(name)
      }
    }
    const leaving = new AbortController()
    setTimeout(() => leaving.abort('Page closed'), 100)
    await Promise.all([
      wait('First read waits', leaving.signal).then((outcome) =>
        recorder.say(`The first read ${outcome}. The request keeps running.`),
      ),
      wait('Second read waits').then((outcome) =>
        recorder.say(`The second read ${outcome}. Requests sent: ${requests}.`),
      ),
    ])
  })
  return {
    description: 'Two reads of customer 42 start together. The first is cancelled after 100 ms.',
    spans,
    events,
  }
}

export const recordings: Readonly<Record<string, () => Promise<Recording>>> = {
  'late-read': recordLateRead,
  'shared-refresh': recordSharedRefresh,
}
