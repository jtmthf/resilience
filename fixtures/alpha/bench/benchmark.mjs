import { benchmarkWorkloadTokens, runBenchmark } from '../../benchmark-harness.mjs'
import { joinTokens } from '../dist/index.js'

function noopControl() {
  return ''
}

await runBenchmark({
  fixture: '@fixture/alpha',
  label: 'alpha',
  operation: {
    name: 'joinTokens',
    run: joinTokens,
    expectedResult: 'Hello World Mixed case  tokens Final',
  },
  control: {
    name: 'noop',
    run: noopControl,
    expectedResult: '',
  },
  tokens: benchmarkWorkloadTokens,
})
