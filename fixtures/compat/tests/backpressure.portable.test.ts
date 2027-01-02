import { Queue } from '@resiliencejs/admission'
import { ClosedError } from '@resiliencejs/sync'
import { expect, it } from '@fixture/test-runner'
import { LogBuffer } from './backpressure-example.ts'

function connectedBuffer() {
  const calls: string[] = []
  const buffer = new LogBuffer({
    pause: () => calls.push('pause'),
    resume: () => calls.push('resume'),
  })
  const receive = (count: number) => {
    for (let index = 0; index < count; index++) expect(buffer.receive(`line ${index}`)).toBe(true)
  }
  return { buffer, calls, receive }
}

it('pauses a connection with space left for lines on their way, and resumes it later', async () => {
  const { buffer, calls, receive } = connectedBuffer()
  receive(799)
  expect(calls).toEqual([])
  receive(201)
  expect(calls).toEqual(['pause'])
  expect(buffer.receive('one too many')).toBe(false)
  let written = 0
  let writtenAtResume: number | undefined
  const writing = buffer.write(async () => {
    written++
    if (calls.length === 2) writtenAtResume ??= written
    if (written === 1_000) buffer.close()
  })
  await writing
  expect(writtenAtResume).toBe(800)
  expect(calls).toEqual(['pause', 'resume'])
})

it('reads the next batch of an archive only once the lines are low', async () => {
  const { buffer, calls, receive } = connectedBuffer()
  receive(800)
  const batches = [['a', 'b'], ['c']]
  let reads = 0
  const copied = buffer.copy(async () => {
    reads++
    return batches.shift()
  })
  await Promise.resolve()
  expect(reads).toBe(0)
  const lines: string[] = []
  const writing = buffer.write(async (line) => {
    lines.push(line)
  })
  await copied
  expect(reads).toBe(3)
  expect(calls).toEqual(['pause', 'resume'])
  buffer.close()
  await writing
  expect(lines.slice(-3)).toEqual(['a', 'b', 'c'])
})

it('ends a copy that waits when the buffer closes', async () => {
  const { buffer, receive } = connectedBuffer()
  receive(800)
  const copied = buffer.copy(async () => undefined)
  buffer.close()
  await expect(copied).rejects.toThrow(ClosedError)
})

it('lets another producer take the space before the one that was told resumes', async () => {
  const queue = new Queue<string>({ capacity: { count: 1 } })
  queue.tryEnqueue('a')
  const told = queue.whenReady().then(() => queue.tryEnqueue('told'))
  queue.tryDequeue()
  expect(queue.tryEnqueue('other')).toEqual({ kind: 'accepted' })
  expect(await told).toEqual({ kind: 'full' })
})
