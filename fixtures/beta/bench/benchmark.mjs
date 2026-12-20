import { joinTokens } from '@fixture/alpha'
import { benchmarkWorkloadTokens, runBenchmark } from '../../benchmark-harness.mjs'
import { summarizeTokens } from '../dist/index.js'

await runBenchmark({
  fixture: '@fixture/beta',
  label: 'beta',
  operation: {
    name: 'summarizeTokens',
    run: summarizeTokens,
    expectedResult: '[Hello World Mixed case  tokens Final]',
  },
  control: {
    name: 'joinTokens (from @fixture/alpha)',
    run: joinTokens,
    expectedResult: 'Hello World Mixed case  tokens Final',
  },
  tokens: benchmarkWorkloadTokens,
})
