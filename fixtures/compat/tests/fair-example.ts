import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Generation {
  readonly tenant: string
  readonly prompt: string
  /** The most tokens that it can take. */
  readonly tokens: number
  readonly interactive: boolean
}

export interface GenerationBacklogOptions {
  /** Limits what waits here, in tokens. */
  readonly maxTokens: number
  /** Tenants that receive three times the tokens of others. */
  readonly premium: ReadonlySet<string>
}

/** Shares a model between tenants by tokens, so that nobody can keep it busy alone. */
export class GenerationBacklog {
  readonly #generations: Queue<Generation>

  constructor({ maxTokens, premium }: GenerationBacklogOptions) {
    this.#generations = new Queue<Generation>({
      capacity: { weight: maxTokens },
      weight: ({ tokens }) => tokens,
      overflow: 'reject',
      order: {
        fairBy: ({ tenant }) => tenant,
        // A turn is worth 3,000 or 1,000 tokens.
        share: ({ tenant }) => (premium.has(tenant) ? 3_000 : 1_000),
        // Only among the generations of one tenant.
        priority: ({ interactive }) => (interactive ? 1 : 0),
      },
    })
  }

  /** How many tenants have generations waiting. */
  get tenants(): number {
    return this.#generations.snapshot().activeGroups
  }

  /** Returns false if too much is waiting already. */
  request(generation: Generation): boolean {
    return this.#generations.tryEnqueue(generation).kind === 'accepted'
  }

  /** Generates one after another until the backlog is closed and empty. */
  async work(
    generate: (generation: Generation) => Promise<void>,
    options?: WaitOptions,
  ): Promise<void> {
    for await (const generation of this.#generations.items(options)) await generate(generation)
  }

  close(): void {
    this.#generations.close()
  }
}
