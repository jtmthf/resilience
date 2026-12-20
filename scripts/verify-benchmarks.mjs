import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const expectedBenchmarks = {
  alpha: {
    fixture: '@fixture/alpha',
    operation: 'joinTokens',
    control: 'noop',
  },
  beta: {
    fixture: '@fixture/beta',
    operation: 'summarizeTokens',
    control: 'joinTokens (from @fixture/alpha)',
  },
}

function runPnpm(args, { expectFailure = false } = {}) {
  const result = spawnSync('pnpm', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      CI: '1',
      NO_COLOR: '1',
      TURBO_TELEMETRY_DISABLED: '1',
    },
  })

  const output = stripVTControlCharacters(`${result.stdout ?? ''}${result.stderr ?? ''}`)
  if (result.error) {
    throw result.error
  }
  if (expectFailure) {
    if (result.status === 0) {
      throw new Error(`Expected command to fail: pnpm ${args.join(' ')}\n${output}`)
    }
  } else if (result.status !== 0) {
    throw new Error(`Command failed: pnpm ${args.join(' ')}\n${output}`)
  }
  return output
}

function runTurbo(args, options) {
  return runPnpm(['exec', 'turbo', 'run', ...args], options)
}

function assert(condition, message, output) {
  if (!condition) {
    throw new Error(`${message}${output ? `\n\nCommand output:\n${output}` : ''}`)
  }
}

function section(title) {
  console.log(`\n## ${title}`)
}

function cleanOutputs() {
  for (const path of [
    'fixtures/alpha/dist',
    'fixtures/beta/dist',
    'fixtures/alpha/.turbo',
    'fixtures/beta/.turbo',
    '.turbo/cache',
  ]) {
    rmSync(resolve(root, path), { recursive: true, force: true })
  }
}

function extractBenchmarkRuns(output, label) {
  const markers = [
    ...output.matchAll(new RegExp(`${label} benchmark run marker: ([A-Za-z0-9-]+)`, 'g')),
  ].map((match) => match[1])

  const reports = []
  for (const line of output.split('\n')) {
    const reportMarker = `${label} benchmark report: `
    const markerIndex = line.indexOf(reportMarker)
    if (markerIndex === -1) {
      continue
    }
    const json = line.slice(markerIndex + reportMarker.length).trim()
    try {
      reports.push(JSON.parse(json))
    } catch (error) {
      throw new Error(`Could not parse ${label} benchmark report JSON:\n${line}`, {
        cause: error,
      })
    }
  }

  return { markers, reports }
}

function assertNumber(value, label, { positive = false, nonNegative = false } = {}) {
  assert(
    typeof value === 'number' && Number.isFinite(value),
    `${label} must be a finite number; received ${JSON.stringify(value)}`,
  )
  if (positive) {
    assert(value > 0, `${label} must be positive; received ${value}`)
  }
  if (nonNegative) {
    assert(value >= 0, `${label} must not be negative; received ${value}`)
  }
}

function assertReport(label, report, output) {
  const expected = expectedBenchmarks[label]
  assert(report.schemaVersion === 1, `${label} report must declare schemaVersion 1`, output)
  assert(report.benchmark?.fixture === expected.fixture, `${label} report fixture mismatch`, output)
  assert(report.benchmark?.label === label, `${label} report label mismatch`, output)
  assert(
    report.benchmark?.operation === expected.operation,
    `${label} report operation mismatch`,
    output,
  )
  assert(report.benchmark?.control === expected.control, `${label} report control mismatch`, output)
  assert(
    report.benchmark.operation !== report.benchmark.control,
    `${label} benchmark must compare against a distinct control`,
    output,
  )
  assert(
    Array.isArray(report.benchmark?.workload?.tokens) &&
      report.benchmark.workload.tokens.length > 0,
    `${label} report must describe a non-empty workload`,
    output,
  )
  assert(
    typeof report.benchmark.workload.expectedOperationResult === 'string',
    `${label} report must include the expected operation result`,
    output,
  )
  assert(
    typeof report.benchmark.workload.expectedControlResult === 'string',
    `${label} report must include the expected control result`,
    output,
  )

  assert(
    typeof report.run?.marker === 'string' && report.run.marker.length > 0,
    `${label} report must include a run marker`,
    output,
  )
  assert(
    typeof report.run?.startedAt === 'string' && !Number.isNaN(Date.parse(report.run.startedAt)),
    `${label} report must include a valid start timestamp`,
    output,
  )
  assertNumber(report.run?.durationMs, `${label} run.durationMs`, { positive: true })

  assert(
    typeof report.environment?.nodeVersion === 'string' &&
      report.environment.nodeVersion.startsWith('v'),
    `${label} report must include the Node.js version`,
    output,
  )
  assert(
    typeof report.environment?.v8Version === 'string' && report.environment.v8Version.length > 0,
    `${label} report must include the V8 version`,
    output,
  )
  assert(
    typeof report.environment?.platform === 'string' && report.environment.platform.length > 0,
    `${label} report must include the platform`,
    output,
  )
  assert(
    typeof report.environment?.architecture === 'string' &&
      report.environment.architecture.length > 0,
    `${label} report must include the architecture`,
    output,
  )
  assert(
    typeof report.environment?.osRelease === 'string' && report.environment.osRelease.length > 0,
    `${label} report must include the OS release`,
    output,
  )
  assert(
    typeof report.environment?.cpuModel === 'string' && report.environment.cpuModel.length > 0,
    `${label} report must include the CPU model`,
    output,
  )
  assert(
    Number.isInteger(report.environment?.cpuCount) && report.environment.cpuCount > 0,
    `${label} report must include the CPU count`,
    output,
  )
  assertNumber(report.environment?.totalMemoryBytes, `${label} environment.totalMemoryBytes`, {
    positive: true,
  })

  for (const unit of [
    'time',
    'executionOverhead',
    'throughput',
    'allocations',
    'memory',
    'eventLoopDelay',
    'eventLoopUtilization',
  ]) {
    assert(
      typeof report.units?.[unit] === 'string' && report.units[unit].length > 0,
      `${label} report must declare units.${unit}`,
      output,
    )
  }

  assert(
    Number.isInteger(report.sampling?.warmupIterations) && report.sampling.warmupIterations > 0,
    `${label} report must include warmup iterations`,
    output,
  )
  assert(
    Number.isInteger(report.sampling?.samples) && report.sampling.samples > 0,
    `${label} report must include the sample count`,
    output,
  )
  assert(
    Number.isInteger(report.sampling?.operationsPerSample) &&
      report.sampling.operationsPerSample > 0,
    `${label} report must include operations per sample`,
    output,
  )
  assert(
    Number.isInteger(report.sampling?.allocationIterations) &&
      report.sampling.allocationIterations > 0,
    `${label} report must include allocation measurement iterations`,
    output,
  )
  assert(
    Number.isInteger(report.sampling?.eventLoopResolutionMs) &&
      report.sampling.eventLoopResolutionMs > 0,
    `${label} report must include the event-loop monitor resolution`,
    output,
  )

  const executionOverhead = report.executionOverhead
  assertNumber(
    executionOverhead?.operationMedianMsPerOperation,
    `${label} executionOverhead.operationMedianMsPerOperation`,
    { nonNegative: true },
  )
  assertNumber(
    executionOverhead?.controlMedianMsPerOperation,
    `${label} executionOverhead.controlMedianMsPerOperation`,
    { nonNegative: true },
  )
  assertNumber(
    executionOverhead?.overheadMsPerOperation,
    `${label} executionOverhead.overheadMsPerOperation`,
  )
  assertNumber(
    executionOverhead?.overheadPercentOfControl,
    `${label} executionOverhead.overheadPercentOfControl`,
  )

  assertNumber(
    report.throughput?.operationOperationsPerSecond,
    `${label} throughput.operationOperationsPerSecond`,
    { positive: true },
  )
  assertNumber(
    report.throughput?.controlOperationsPerSecond,
    `${label} throughput.controlOperationsPerSecond`,
    { positive: true },
  )

  assertNumber(
    report.allocations?.operationBytesPerOperation,
    `${label} allocations.operationBytesPerOperation`,
  )
  assertNumber(
    report.allocations?.controlBytesPerOperation,
    `${label} allocations.controlBytesPerOperation`,
  )
  assertNumber(
    report.allocations?.overheadBytesPerOperation,
    `${label} allocations.overheadBytesPerOperation`,
  )

  assertNumber(report.memory?.rssBytes, `${label} memory.rssBytes`, { positive: true })
  assertNumber(report.memory?.heapUsedBytes, `${label} memory.heapUsedBytes`, { positive: true })
  assertNumber(report.memory?.heapTotalBytes, `${label} memory.heapTotalBytes`, { positive: true })
  assertNumber(report.memory?.externalBytes, `${label} memory.externalBytes`, { nonNegative: true })
  assertNumber(report.memory?.peakRssBytes, `${label} memory.peakRssBytes`, { positive: true })

  assertNumber(report.eventLoop?.utilizationPercent, `${label} eventLoop.utilizationPercent`, {
    nonNegative: true,
  })
  assertNumber(report.eventLoop?.activeMs, `${label} eventLoop.activeMs`, { nonNegative: true })
  assertNumber(report.eventLoop?.idleMs, `${label} eventLoop.idleMs`, { nonNegative: true })
  assertNumber(report.eventLoop?.delayMeanMs, `${label} eventLoop.delayMeanMs`, {
    nonNegative: true,
  })
  assertNumber(report.eventLoop?.delayP99Ms, `${label} eventLoop.delayP99Ms`, {
    nonNegative: true,
  })
  assertNumber(report.eventLoop?.delayMaxMs, `${label} eventLoop.delayMaxMs`, {
    nonNegative: true,
  })
}

function assertSingleExecution(label, runs, output) {
  assert(
    runs.reports.length === 1 && runs.markers.length === 1,
    `Expected ${label} to execute exactly one benchmark request`,
    output,
  )
  assert(
    runs.reports[0].run.marker === runs.markers[0],
    `Expected ${label} benchmark marker and report to describe the same run`,
    output,
  )
  assertReport(label, runs.reports[0], output)
}

try {
  section('Selecting @fixture/alpha runs only the alpha benchmark against its control')
  cleanOutputs()
  const alphaOutput = runTurbo(['benchmark', '--filter=@fixture/alpha'])
  console.log(alphaOutput)
  const alphaRuns = extractBenchmarkRuns(alphaOutput, 'alpha')
  const betaRunsInAlphaSelection = extractBenchmarkRuns(alphaOutput, 'beta')
  assertSingleExecution('alpha', alphaRuns, alphaOutput)
  assert(
    betaRunsInAlphaSelection.reports.length === 0 && betaRunsInAlphaSelection.markers.length === 0,
    'Expected selecting @fixture/alpha to skip the @fixture/beta benchmark',
    alphaOutput,
  )

  section('Selecting @fixture/beta runs only the beta benchmark after building its prerequisite')
  cleanOutputs()
  const betaOutput = runTurbo(['benchmark', '--filter=@fixture/beta'])
  console.log(betaOutput)
  const betaRuns = extractBenchmarkRuns(betaOutput, 'beta')
  const alphaRunsInBetaSelection = extractBenchmarkRuns(betaOutput, 'alpha')
  assertSingleExecution('beta', betaRuns, betaOutput)
  assert(
    alphaRunsInBetaSelection.reports.length === 0 && alphaRunsInBetaSelection.markers.length === 0,
    'Expected selecting @fixture/beta to skip the @fixture/alpha benchmark',
    betaOutput,
  )
  assert(
    betaOutput.includes('@fixture/alpha:build') && betaOutput.includes('@fixture/beta:build'),
    'Expected selecting @fixture/beta to build its prerequisite and the dependent fixture',
    betaOutput,
  )

  section('Repeated benchmark requests execute fresh measurements even when builds are cached')
  cleanOutputs()
  const initialBuild = runTurbo(['build', '--filter=@fixture/beta'])
  console.log(initialBuild)
  const cachedBuild = runTurbo(['build', '--filter=@fixture/beta'])
  console.log(cachedBuild)
  assert(
    /Cached:\s+2 cached, 2 total/.test(cachedBuild),
    'Expected both fixture builds to be cache hits before benchmarking',
    cachedBuild,
  )

  const repeatedRuns = []
  for (const run of [1, 2]) {
    const output = runPnpm(['benchmark'])
    console.log(output)
    const alpha = extractBenchmarkRuns(output, 'alpha')
    const beta = extractBenchmarkRuns(output, 'beta')
    assertSingleExecution('alpha', alpha, output)
    assertSingleExecution('beta', beta, output)
    assert(
      output.includes('@fixture/alpha:build: cache hit') &&
        output.includes('@fixture/beta:build: cache hit'),
      `Expected benchmark run ${run} to reuse the cached builds`,
      output,
    )
    repeatedRuns.push({
      alphaMarker: alpha.markers[0],
      betaMarker: beta.markers[0],
      alpha: alpha.reports[0],
      beta: beta.reports[0],
    })
  }

  assert(
    repeatedRuns[0].alphaMarker !== repeatedRuns[1].alphaMarker,
    'Expected repeated alpha benchmark requests to execute fresh measurements',
    JSON.stringify(repeatedRuns),
  )
  assert(
    repeatedRuns[0].betaMarker !== repeatedRuns[1].betaMarker,
    'Expected repeated beta benchmark requests to execute fresh measurements',
    JSON.stringify(repeatedRuns),
  )
  assert(
    repeatedRuns[0].alpha.run.marker === repeatedRuns[0].alphaMarker &&
      repeatedRuns[1].alpha.run.marker === repeatedRuns[1].alphaMarker &&
      repeatedRuns[0].beta.run.marker === repeatedRuns[0].betaMarker &&
      repeatedRuns[1].beta.run.marker === repeatedRuns[1].betaMarker,
    'Expected each repeated report to carry its own run marker',
    JSON.stringify(repeatedRuns),
  )

  console.log('\nAll benchmark workflow checks passed.')
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
