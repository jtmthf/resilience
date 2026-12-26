import { it } from '@fixture/test-runner'
import { runDeterministicChecks } from './execution.ts'

it('replays seeded executions against the same traces on every host', runDeterministicChecks)
