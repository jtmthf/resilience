import { joinTokens } from '@fixture/alpha'
import { runBenchmark } from '../../benchmark-harness.mjs'
import { summarizeTokens } from '../dist/index.js'

const tokens = Object.freeze(['  hello ', 'WORLD', '', '  mixed CASE  tokens ', 'final'])

await runBenchmark({
  fixture: '@fixture/beta',
  label: 'beta',
  operationName: 'summarizeTokens',
  operation: summarizeTokens,
  controlName: 'joinTokens (from @fixture/alpha)',
  control: joinTokens,
  tokens,
  expectedOperationResult: '[Hello World Mixed case  tokens Final]',
  expectedControlResult: 'Hello World Mixed case  tokens Final',
})
