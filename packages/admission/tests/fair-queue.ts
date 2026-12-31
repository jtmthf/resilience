import { Queue, type FairOrder, type QueueOptions } from '../src/index.js'

export interface Job {
  readonly group: string
  readonly name: string
  readonly weight?: number
  readonly rank?: number
}

/** `job('a1')` is a job of group `a`. */
export const job = (name: string, options: Partial<Job> = {}): Job => ({
  group: name.slice(0, 1),
  name,
  ...options,
})

export const byGroup = ({ group }: Job): string => group
export const priority = ({ rank }: Job): number | undefined => rank

export function fairQueue(
  order: FairOrder<Job> = { fairBy: byGroup },
  options: QueueOptions<Job> = {},
): Queue<Job> {
  return new Queue<Job>({ weight: ({ weight = 1 }) => weight, order, ...options })
}

/** Jobs with these names, which are separated by spaces. */
export const jobs = (names: string, options?: Partial<Job>): Job[] =>
  names.split(' ').map((name) => job(name, options))

/** Adds jobs, or plain ones with these names. */
export function add(queue: Queue<Job>, added: string | readonly Job[]): void {
  for (const each of typeof added === 'string' ? jobs(added) : added) queue.tryEnqueue(each)
}

/** Takes up to `limit` values and returns their names. */
export function take(queue: Queue<Job>, limit: number = Infinity): string {
  const names: string[] = []
  while (names.length < limit) {
    const next = queue.tryDequeue()
    if (next.kind !== 'item') break
    names.push(next.value.name)
  }
  return names.join(' ')
}
