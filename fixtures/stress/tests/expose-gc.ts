import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

// Vitest workers start without --expose-gc, which the retention probe needs.
setFlagsFromString('--expose-gc')
globalThis.gc = runInNewContext('gc') as NonNullable<typeof globalThis.gc>
