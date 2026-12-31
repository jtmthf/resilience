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
