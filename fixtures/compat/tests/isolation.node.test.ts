import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { it } from 'vitest'

// Vitest itself needs host timers, so the traps run in a separate process.
it('replays executions without host clocks, timers or randomness', () => {
  execFileSync(process.execPath, [join(import.meta.dirname, 'isolated.ts')], { stdio: 'pipe' })
})
