import type { KeyedRunner } from '../src/sequential-keys.ts'

/**
 * Keeps a record of every call, which holds neither its key nor its outcome. Each one is large
 * enough to pass the heap limit within a segment of 2,000 keys, so garbage collection cannot shift
 * the report.
 */
export class RecordingRunner implements KeyedRunner {
  readonly #runner: KeyedRunner
  readonly #records: (readonly number[])[] = []

  constructor(runner: KeyedRunner) {
    this.#runner = runner
  }

  get size(): number {
    return this.#runner.size
  }

  run(key: unknown, work: () => Promise<object>): Promise<object> {
    this.#records.push(Array.from({ length: 64 }, () => this.#records.length))
    return this.#runner.run(key, work)
  }
}
