import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { greet } from './bounded-read.ts'

// A customer service that answers /fast at once and /slow after five seconds.
const server = createServer((request, response) => {
  setTimeout(() => response.end('Ada'), request.url === '/slow' ? 5_000 : 0)
})
await new Promise<void>((resolve) => {
  server.listen(0, '127.0.0.1', resolve)
})
const { port } = server.address() as AddressInfo

for (const path of ['/fast', '/slow']) {
  const startedAt = performance.now()
  const greeting = await greet(`http://127.0.0.1:${port}${path}`)
  console.log(`${path}: ${greeting} (${Math.round((performance.now() - startedAt) / 1000)} s)`)
}
server.close()
server.closeAllConnections()
