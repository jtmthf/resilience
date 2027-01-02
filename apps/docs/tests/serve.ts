import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export interface Site {
  readonly origin: string
  stop(): Promise<void>
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('No port is free')
  server.close()
  await once(server, 'close')
  return address.port
}

/** Serves the last build. The environment decides whether it acts as production. */
export async function serveBuild(environment: Record<string, string> = {}): Promise<Site> {
  const port = await freePort()
  const next = createRequire(import.meta.url).resolve('next/dist/bin/next')
  const server = spawn(process.execPath, [next, 'start', '-p', String(port), '-H', '127.0.0.1'], {
    cwd: resolve(import.meta.dirname, '..'),
    env: { ...process.env, VERCEL_ENV: '', ...environment, NODE_ENV: 'production' },
  })
  let output = ''
  server.stdout.on('data', (chunk) => (output += chunk))
  server.stderr.on('data', (chunk) => (output += chunk))
  const origin = `http://127.0.0.1:${port}`
  for (const deadline = Date.now() + 20_000; ;) {
    if (server.exitCode !== null) throw new Error(`The site did not start:\n${output}`)
    const response = await fetch(origin).catch(() => undefined)
    if (response?.ok) break
    if (Date.now() > deadline) throw new Error(`The site did not answer:\n${output}`)
    await sleep(50)
  }
  return {
    origin,
    stop: async () => {
      if (server.exitCode !== null) return
      server.kill()
      await once(server, 'exit')
    },
  }
}
