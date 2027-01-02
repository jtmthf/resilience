import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { Queue } from '../src/index.js'

const CAPACITY = { count: 4, weight: 7 }
const MARKS = { count: { high: 3, low: 1 }, weight: { high: 5, low: 2 } }

interface Call {
  outcome: string
  readonly side: 'producer' | 'watcher'
  readonly weight: number
}

/** The promises of models/queue/Readiness.tla. */
class Rules {
  readonly calls: Call[] = []
  readonly buffer: number[] = []
  paused = false
  closed = false
  /** The situations worth checking that came up. */
  readonly reached = new Set<string>()

  get weight(): number {
    return this.buffer.reduce((total, weight) => total + weight, 0)
  }

  pending(side: Call['side']): Call[] {
    return this.calls.filter((call) => call.side === side && call.outcome === 'pending')
  }

  fits(weight: number): boolean {
    return this.buffer.length < CAPACITY.count && this.weight + weight <= CAPACITY.weight
  }

  isReady(weight: number): boolean {
    return !this.paused && this.pending('producer').length === 0 && this.fits(weight)
  }

  settle(): void {
    if (this.closed) return
    for (const producer of this.pending('producer')) {
      if (!this.fits(producer.weight)) break
      this.buffer.push(producer.weight)
      producer.outcome = 'accepted'
    }
    const { length } = this.buffer
    if (length >= MARKS.count.high || this.weight >= MARKS.weight.high) this.paused = true
    else if (length <= MARKS.count.low && this.weight <= MARKS.weight.low) {
      if (this.paused) this.reached.add('resumed')
      this.paused = false
    } else if (this.paused) this.reached.add('still paused between the marks')
    for (const watcher of this.pending('watcher')) {
      if (this.isReady(watcher.weight)) watcher.outcome = 'ready'
      else if (this.paused) continue
      else if (this.fits(watcher.weight)) this.reached.add('behind a producer although it fits')
      else this.reached.add('too heavy although intake is not paused')
    }
  }

  call(side: Call['side'], weight: number): void {
    const call: Call = { outcome: 'pending', side, weight }
    if (this.closed) call.outcome = 'closed'
    this.calls.push(call)
    this.settle()
  }

  take(): void {
    this.buffer.shift()
    this.settle()
  }

  interrupt(call: Call | undefined): void {
    if (call?.outcome === 'pending') call.outcome = 'interrupted'
    this.settle()
  }

  close(): void {
    this.closed = true
    for (const call of this.calls) if (call.outcome === 'pending') call.outcome = 'closed'
  }
}

const actions = array(
  oneof(
    { weight: 4, arbitrary: record({ kind: constantFrom('enqueue'), number: nat(3) }) },
    { weight: 4, arbitrary: record({ kind: constantFrom('take'), number: nat(0) }) },
    { weight: 3, arbitrary: record({ kind: constantFrom('watch'), number: nat(3) }) },
    { weight: 1, arbitrary: record({ kind: constantFrom('interrupt'), number: nat(30) }) },
  ),
  { minLength: 5, maxLength: 40 },
)

it('tells callers of readiness as its rules do', async () => {
  const reached = new Set<string>()
  const runs: Promise<void>[] = []
  await assert(
    property(actions, (steps) => {
      const rules = new Rules()
      const queue = new Queue<number>({
        capacity: CAPACITY,
        waiters: { producers: 50 },
        watermarks: MARKS,
        weight: (weight) => weight,
      })
      const outcomes: string[] = []
      const controllers: AbortController[] = []
      const follow = (wait: (signal: AbortSignal) => Promise<unknown>, fulfilled: string) => {
        const index = outcomes.push('pending') - 1
        const controller = new AbortController()
        controllers.push(controller)
        return wait(controller.signal).then(
          () => (outcomes[index] = fulfilled),
          (error: unknown) => (outcomes[index] = error === 'stop' ? 'interrupted' : 'closed'),
        )
      }
      const ends: Promise<unknown>[] = []
      const check = () => {
        expect(queue.snapshot()).toMatchObject({
          buffered: rules.buffer.length,
          bufferedWeight: rules.weight,
          waitingProducers: rules.pending('producer').length,
          waitingForReadiness: rules.pending('watcher').length,
          intakePaused: rules.paused,
        })
      }
      for (const { kind, number } of steps) {
        const weight = number + 1
        if (kind === 'enqueue') {
          ends.push(follow((signal) => queue.enqueue(weight, { signal }), 'accepted'))
          rules.call('producer', weight)
        } else if (kind === 'watch') {
          ends.push(follow((signal) => queue.whenReady({ weight, signal }), 'ready'))
          rules.call('watcher', weight)
        } else if (kind === 'take') {
          queue.tryDequeue()
          rules.take()
        } else {
          controllers[number]?.abort('stop')
          rules.interrupt(rules.calls[number])
        }
        check()
      }
      queue.close()
      rules.close()
      expect(queue.snapshot()).toMatchObject({ waitingProducers: 0, waitingForReadiness: 0 })
      for (const each of rules.reached) reached.add(each)
      const expected = rules.calls.map(({ outcome }) => outcome)
      runs.push(Promise.all(ends).then(() => expect(outcomes).toEqual(expected)))
    }),
    { numRuns: 300 },
  )
  await Promise.all(runs)
  expect([...reached].toSorted()).toEqual([
    'behind a producer although it fits',
    'resumed',
    'still paused between the marks',
    'too heavy although intake is not paused',
  ])
})
