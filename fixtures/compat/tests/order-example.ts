import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'
import { MonotonicInstant } from '@resiliencejs/time'

export interface Render {
  readonly page: string
  /** When the page is needed. All jobs have to use the same clock. */
  readonly due: MonotonicInstant
}

/** Renders pages in the order they are needed, and those needed at the same time in the order they were requested. */
export class RenderQueue {
  readonly #jobs = new Queue<Render>({
    order: { compare: (left, right) => MonotonicInstant.compare(left.due, right.due) },
  })

  /** Throws if the due time comes from another clock. The queue is unaffected. */
  request(job: Render): void {
    this.#jobs.tryEnqueue(job)
  }

  /** Renders the most pressing page each time until the queue is closed and empty. */
  async work(render: (page: string) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const { page } of this.#jobs.items(options)) await render(page)
  }

  close(): void {
    this.#jobs.close()
  }
}
