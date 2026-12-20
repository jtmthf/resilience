import { runBenchmark } from '../../benchmark-harness.mjs'
import { joinTokens } from '../dist/index.js'

const tokens = Object.freeze(['  hello ', 'WORLD', '', '  mixed CASE  tokens ', 'final'])

function noopControl() {
  return ''
}

await runBenchmark({
  fixture: '@fixture/alpha',
  label: 'alpha',
  operationName: 'joinTokens',
  operation: joinTokens,
  controlName: 'noop',
  control: noopControl,
  tokens,
  expectedOperationResult: 'Hello World Mixed case  tokens Final',
  expectedControlResult: '',
})
