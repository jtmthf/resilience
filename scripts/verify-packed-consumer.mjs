import { resolve } from 'node:path'
import {
  assert,
  preparePackedConsumer,
  removeConsumer,
  root,
  runNode,
  runPnpm,
  section,
} from './packed-consumer-harness.mjs'

let consumerRoot

try {
  const prepared = preparePackedConsumer()
  consumerRoot = prepared.consumerRoot
  const { consumerDir } = prepared

  section('Public ESM imports execute and undeclared entry points are inaccessible')
  const runtime = runNode(['runtime.mjs'], { cwd: consumerDir })
  console.log(runtime.output)
  assert(
    runtime.output.includes('Packed consumer runtime checks passed.'),
    'Expected the packed consumer runtime checks to pass',
    runtime.output,
  )

  section('TypeScript resolves the packed declarations and rejects undeclared entry points')
  const typecheck = runPnpm(
    [
      '--dir',
      resolve(root, 'fixtures/alpha'),
      'exec',
      'tsc',
      '--project',
      resolve(consumerDir, 'tsconfig.json'),
    ],
    { cwd: root },
  )
  console.log(typecheck.output)
  assert(
    typecheck.output.trim().length === 0,
    'Expected TypeScript to report no errors',
    typecheck.output,
  )

  console.log('\nAll packed consumer checks passed.')
} finally {
  removeConsumer(consumerRoot)
}
