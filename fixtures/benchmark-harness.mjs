import { cpus, release, totalmem } from 'node:os'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'

const warmupIterations = 2_000
const samples = 5
const operationsPerSample = 20_000
const allocationIterations = 2_000
const eventLoopResolutionMs = 1

const units = {
  time: 'ms',
  executionOverhead: 'ms/operation',
  throughput: 'operations/s',
  allocations: 'bytes/operation (retained heap estimate)',
  memory: 'bytes',
  eventLoopDelay: 'ms',
  eventLoopUtilization: '%',
}

function roundMeasurement(value) {
  if (!Number.isFinite(value)) {
    throw new Error(`Expected a finite measurement, received ${value}`)
  }
  return Number(value.toPrecision(6))
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 0) {
    return (sorted[middle - 1] + sorted[middle]) / 2
  }
  return sorted[middle]
}

function forceGarbageCollection() {
  const gc = globalThis.gc
  if (typeof gc !== 'function') {
    throw new Error(
      'Benchmarks require Node.js --expose-gc. Run them through pnpm benchmark or the fixture benchmark script.',
    )
  }
  gc()
  gc()
}

function yieldToEventLoop() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function measureBatch(operation, tokens, iterations, expectedResult) {
  let checksum = 0
  const startedAt = performance.now()
  for (let index = 0; index < iterations; index += 1) {
    checksum += operation(tokens).length
  }
  const elapsedMs = performance.now() - startedAt
  if (checksum !== expectedResult.length * iterations) {
    throw new Error(
      `Benchmark checksum mismatch: expected ${expectedResult.length * iterations}, received ${checksum}`,
    )
  }
  return elapsedMs
}

function measureRetainedBytesPerOperation(operation, tokens, iterations, expectedResult) {
  forceGarbageCollection()
  const beforeBytes = process.memoryUsage().heapUsed
  const retained = Array.from({ length: iterations })
  for (let index = 0; index < iterations; index += 1) {
    retained[index] = operation(tokens)
  }
  forceGarbageCollection()
  const afterBytes = process.memoryUsage().heapUsed

  let checksum = 0
  for (const result of retained) {
    checksum += result.length
  }
  if (checksum !== expectedResult.length * iterations) {
    throw new Error(
      `Allocation measurement checksum mismatch: expected ${expectedResult.length * iterations}, received ${checksum}`,
    )
  }

  return (afterBytes - beforeBytes) / iterations
}

function histogramDelayMs(value) {
  return Number.isFinite(value) ? value / 1e6 : 0
}

export async function runBenchmark({
  fixture,
  label,
  operationName,
  operation,
  controlName,
  control,
  tokens,
  expectedOperationResult,
  expectedControlResult,
}) {
  if (operation(tokens) !== expectedOperationResult) {
    throw new Error(
      `Operation ${operationName} returned ${JSON.stringify(operation(tokens))} instead of ${JSON.stringify(expectedOperationResult)}`,
    )
  }
  if (control(tokens) !== expectedControlResult) {
    throw new Error(
      `Control ${controlName} returned ${JSON.stringify(control(tokens))} instead of ${JSON.stringify(expectedControlResult)}`,
    )
  }

  const marker = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${process.pid}`
  const startedAt = new Date().toISOString()
  const benchmarkStartedAt = performance.now()

  measureBatch(operation, tokens, warmupIterations, expectedOperationResult)
  measureBatch(control, tokens, warmupIterations, expectedControlResult)

  const histogram = monitorEventLoopDelay({ resolution: eventLoopResolutionMs })
  histogram.enable()
  await yieldToEventLoop()
  const eventLoopStartedAt = performance.eventLoopUtilization()

  const operationSamples = []
  const controlSamples = []
  for (let sample = 0; sample < samples; sample += 1) {
    if (sample % 2 === 0) {
      operationSamples.push(
        measureBatch(operation, tokens, operationsPerSample, expectedOperationResult),
      )
      controlSamples.push(measureBatch(control, tokens, operationsPerSample, expectedControlResult))
    } else {
      controlSamples.push(measureBatch(control, tokens, operationsPerSample, expectedControlResult))
      operationSamples.push(
        measureBatch(operation, tokens, operationsPerSample, expectedOperationResult),
      )
    }
    await yieldToEventLoop()
  }

  const eventLoopUtilization = performance.eventLoopUtilization(eventLoopStartedAt)
  histogram.disable()

  const operationMsPerOperation = operationSamples.map(
    (elapsedMs) => elapsedMs / operationsPerSample,
  )
  const controlMsPerOperation = controlSamples.map((elapsedMs) => elapsedMs / operationsPerSample)
  const operationMedianMsPerOperation = median(operationMsPerOperation)
  const controlMedianMsPerOperation = median(controlMsPerOperation)

  if (operationMedianMsPerOperation <= 0 || controlMedianMsPerOperation <= 0) {
    throw new Error('Expected positive median timings for the operation and its control')
  }

  const overheadMsPerOperation = operationMedianMsPerOperation - controlMedianMsPerOperation
  const overheadPercentOfControl = (overheadMsPerOperation / controlMedianMsPerOperation) * 100

  const controlBytesPerOperation = measureRetainedBytesPerOperation(
    control,
    tokens,
    allocationIterations,
    expectedControlResult,
  )
  const operationBytesPerOperation = measureRetainedBytesPerOperation(
    operation,
    tokens,
    allocationIterations,
    expectedOperationResult,
  )
  const overheadBytesPerOperation = operationBytesPerOperation - controlBytesPerOperation

  forceGarbageCollection()
  const memoryUsage = process.memoryUsage()
  const resourceUsage = process.resourceUsage()
  const cpuList = cpus()
  const durationMs = performance.now() - benchmarkStartedAt

  const report = {
    schemaVersion: 1,
    benchmark: {
      fixture,
      label,
      operation: operationName,
      control: controlName,
      workload: {
        tokens: [...tokens],
        expectedOperationResult,
        expectedControlResult,
      },
    },
    run: {
      marker,
      startedAt,
      durationMs: roundMeasurement(durationMs),
    },
    environment: {
      nodeVersion: process.version,
      v8Version: process.versions.v8,
      platform: process.platform,
      architecture: process.arch,
      osRelease: release(),
      cpuModel: cpuList[0]?.model ?? 'unknown',
      cpuCount: cpuList.length,
      totalMemoryBytes: totalmem(),
    },
    sampling: {
      warmupIterations,
      samples,
      operationsPerSample,
      allocationIterations,
      eventLoopResolutionMs,
    },
    units,
    executionOverhead: {
      operationMedianMsPerOperation: roundMeasurement(operationMedianMsPerOperation),
      controlMedianMsPerOperation: roundMeasurement(controlMedianMsPerOperation),
      overheadMsPerOperation: roundMeasurement(overheadMsPerOperation),
      overheadPercentOfControl: roundMeasurement(overheadPercentOfControl),
    },
    throughput: {
      operationOperationsPerSecond: roundMeasurement(1000 / operationMedianMsPerOperation),
      controlOperationsPerSecond: roundMeasurement(1000 / controlMedianMsPerOperation),
    },
    allocations: {
      operationBytesPerOperation: roundMeasurement(operationBytesPerOperation),
      controlBytesPerOperation: roundMeasurement(controlBytesPerOperation),
      overheadBytesPerOperation: roundMeasurement(overheadBytesPerOperation),
    },
    memory: {
      rssBytes: memoryUsage.rss,
      heapUsedBytes: memoryUsage.heapUsed,
      heapTotalBytes: memoryUsage.heapTotal,
      externalBytes: memoryUsage.external,
      peakRssBytes: resourceUsage.maxRSS * 1024,
    },
    eventLoop: {
      utilizationPercent: roundMeasurement(eventLoopUtilization.utilization * 100),
      activeMs: roundMeasurement(eventLoopUtilization.active),
      idleMs: roundMeasurement(eventLoopUtilization.idle),
      delayMeanMs: roundMeasurement(histogramDelayMs(histogram.mean)),
      delayP99Ms: roundMeasurement(histogramDelayMs(histogram.percentile(99))),
      delayMaxMs: roundMeasurement(histogramDelayMs(histogram.max)),
    },
  }

  console.log(`${label} benchmark run marker: ${marker}`)
  console.log(`  operation: ${operationName} vs control: ${controlName}`)
  console.log(
    `  execution overhead: ${report.executionOverhead.overheadMsPerOperation} ms/operation (${report.executionOverhead.overheadPercentOfControl}% of control)`,
  )
  console.log(`  throughput: ${report.throughput.operationOperationsPerSecond} operations/s`)
  console.log(
    `  allocations: ${report.allocations.operationBytesPerOperation} bytes/operation (retained heap estimate)`,
  )
  console.log(
    `  memory: rss ${report.memory.rssBytes} bytes, heap used ${report.memory.heapUsedBytes} bytes`,
  )
  console.log(
    `  event-loop: ${report.eventLoop.utilizationPercent}% utilization, mean delay ${report.eventLoop.delayMeanMs} ms, max delay ${report.eventLoop.delayMaxMs} ms`,
  )
  console.log(`${label} benchmark report: ${JSON.stringify(report)}`)
}
