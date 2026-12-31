import { Queue, type FairOrder } from '@resiliencejs/admission'
import { expect, it } from '@fixture/test-runner'
import { GenerationBacklog, type Generation } from './fair-example.ts'

it('shares tokens between tenants, however many generations each requests', async () => {
  const backlog = new GenerationBacklog({ maxTokens: 20_000, premium: new Set(['gold']) })
  const requestAll = ({ prompts, ...rest }: Omit<Generation, 'prompt'> & { prompts: string[] }) =>
    prompts.map((prompt) => backlog.request({ ...rest, prompt }))
  requestAll({
    tenant: 'noisy',
    prompts: ['n1', 'n2', 'n3', 'n4'],
    tokens: 1_000,
    interactive: false,
  })
  requestAll({
    tenant: 'gold',
    prompts: ['g1', 'g2', 'g3', 'g4'],
    tokens: 1_500,
    interactive: false,
  })
  requestAll({ tenant: 'quiet', prompts: ['q1'], tokens: 2_000, interactive: false })
  backlog.request({ tenant: 'quiet', prompt: 'q2', tokens: 500, interactive: true })
  expect(
    requestAll({ tenant: 'noisy', prompts: ['huge'], tokens: 10_000, interactive: false }),
  ).toEqual([false])
  expect(backlog.tenants).toBe(3)
  backlog.close()
  const generated: string[] = []
  await backlog.work(({ prompt }) => {
    generated.push(prompt)
    return Promise.resolve()
  })
  expect(generated).toEqual(['n1', 'g1', 'g2', 'q2', 'n2', 'g3', 'g4', 'n3', 'q1', 'n4'])
  expect(backlog.tenants).toBe(0)
})

it('applies a scheduler to one group at a time', () => {
  const order: FairOrder<string> = {
    fairBy: (value) => value.charAt(0),
    schedule: ({ eligible }) => {
      const entry = eligible.at(-1)
      return entry === undefined ? { kind: 'wait' } : { kind: 'select', entry }
    },
  }
  const queue = new Queue<string>({ order })
  for (const value of ['a1', 'a2', 'b1', 'b2']) queue.tryEnqueue(value)
  const taken = [1, 2, 3, 4].map(() => queue.tryDequeue())
  expect(taken).toEqual(['a2', 'b2', 'a1', 'b1'].map((value) => ({ kind: 'item', value })))
})
