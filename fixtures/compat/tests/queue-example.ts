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
