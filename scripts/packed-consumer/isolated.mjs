// This process exits after the scenario. Install traps before loading the packed modules.
function forbid(target, key) {
  function unexpected() {
    process.exitCode = 1
    throw new Error('Unexpected host access: ' + key)
  }
  Object.defineProperty(target, key, { value: unexpected })
}

forbid(Math, 'random')
forbid(performance, 'now')
forbid(globalThis, 'Date')
forbid(Date, 'now')
forbid(AbortSignal, 'timeout')
forbid(crypto, 'getRandomValues')
forbid(crypto, 'randomUUID')
if (globalThis.Temporal) forbid(Temporal, 'Now')
for (const key of ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask']) {
  forbid(globalThis, key)
}
const { runExecution, runOrderChecks, runRunaway } = await import('./execution.mjs')
await runExecution()
runOrderChecks()
runRunaway()
