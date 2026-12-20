import { isDeepStrictEqual } from 'node:util'
import { assert, run, section, withPackedConsumer } from './packed-consumer-harness.mjs'
import { runInBrowser } from './portable-hosts/browser.mjs'
import { runInEdge } from './portable-hosts/edge.mjs'

const expectedPortableResult = {
  joinTokens: ['Hello World', '', '', 'Mixed case Multi   space Tokens'],
  summarizeTokens: ['[Hello World]', '(none)', '(none)', '[Mixed case Multi   space Tokens]'],
}

function parseScenarioResult(output, label) {
  try {
    return JSON.parse(output.trim())
  } catch (error) {
    throw new Error(`${label} did not produce a JSON scenario result:\n${output}`, {
      cause: error,
    })
  }
}

function assertEquivalentResult(host, result) {
  assert(
    isDeepStrictEqual(result, expectedPortableResult),
    `${host} produced different observable results.\nExpected: ${JSON.stringify(
      expectedPortableResult,
    )}\nReceived: ${JSON.stringify(result)}`,
  )
}

function reportHostResult(host, result) {
  assertEquivalentResult(host, result)
  console.log(`${host} matched expected portable behavior.`)
}

function hostVersion(command) {
  try {
    return run(command, ['--version']).output.trim()
  } catch (error) {
    throw new Error(
      `Missing required host executable "${command}". Install the tested version documented in README.md.\n${error.message}`,
      { cause: error },
    )
  }
}

function runCommandHost(label, command, args, consumerDir, version) {
  const host = `${label} (${version})`
  const result = run(command, args, { cwd: consumerDir })
  reportHostResult(host, parseScenarioResult(result.output, host))
}

await withPackedConsumer(async ({ consumerDir }) => {
  section('Node.js executes the portable scenario from the packed consumer')
  runCommandHost('Node.js', process.execPath, ['portable-runner.mjs'], consumerDir, process.version)

  section('Bun executes the portable scenario from the packed consumer')
  const bunVersion = hostVersion('bun')
  runCommandHost('Bun', 'bun', ['portable-runner.mjs'], consumerDir, bunVersion)

  section('Deno executes the portable scenario from the packed consumer')
  const denoVersion = hostVersion('deno').split('\n')[0]
  runCommandHost('Deno', 'deno', ['run', 'portable-runner.mjs'], consumerDir, denoVersion)

  section('Chromium executes the portable scenario from the packed consumer')
  const browser = await runInBrowser(consumerDir)
  reportHostResult(`Browser (${browser.version})`, browser.result)

  section('Cloudflare Workers executes the portable scenario from the packed consumer')
  const edge = await runInEdge(consumerDir)
  reportHostResult(`Edge (${edge.version})`, edge.result)

  console.log('\nAll portable host checks passed.')
})
