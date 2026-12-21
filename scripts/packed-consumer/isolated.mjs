// This process exits after the scenario. Install traps before loading the packed modules.
function forbid(target, key) {
  Object.defineProperty(target, key, {
    get() {
      process.exitCode = 1
      throw new Error('Unexpected host access: ' + key)
    },
  })
}

forbid(Math, 'random')
forbid(process, 'hrtime')
forbid(process, 'uptime')
forbid(AbortSignal, 'timeout')
if (globalThis.Temporal) forbid(Temporal, 'Now')
for (const key of [
  'Date',
  'performance',
  'crypto',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
]) {
  forbid(globalThis, key)
}

const { runDeterministicChecks } = await import('./execution.mjs')
await runDeterministicChecks()
