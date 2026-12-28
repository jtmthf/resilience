// The example in packages/sync/README.md, run on every supported host.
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
