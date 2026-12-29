import { KeyedSemaphore, type WaitOptions } from '@resiliencejs/sync'

export interface Report {
  readonly tenant: string
  /** Queries the report runs at once, no more than the limit for each tenant. */
  readonly queries: number
}

/** Builds reports while each tenant stays within its own share of the database. */
export class Reports {
  readonly #build: (report: Report) => Promise<string>
  readonly #queries: KeyedSemaphore<string>

  constructor(build: (report: Report) => Promise<string>, queriesPerTenant: number) {
    this.#build = build
    this.#queries = new KeyedSemaphore(queriesPerTenant)
  }

  /** Waits only for reports of the same tenant. Interrupting it skips a report that has yet to start. */
  build(report: Report, options?: WaitOptions): Promise<string> {
    const { tenant, queries } = report
    return this.#queries.run(tenant, () => this.#build(report), { ...options, weight: queries })
  }

  /** Builds the report now, or returns undefined if its tenant is too busy. */
  async tryBuild(report: Report): Promise<string | undefined> {
    using permit = this.#queries.tryAcquire(report.tenant, { weight: report.queries })
    if (!permit) return undefined
    return await this.#build(report)
  }

  get activeTenants(): number {
    return this.#queries.size
  }
}
