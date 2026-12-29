import { ResourcePool } from '@resiliencejs/sync'

const buffers = new ResourcePool({ max: 2, create: (): Uint8Array => new Uint8Array(4096) })

export function copyChunk(bytes: Uint8Array): Promise<Uint8Array> {
  return buffers.use((buffer) => {
    buffer.set(bytes)
    // Return a copy so the next borrower can overwrite the buffer.
    return buffer.slice(0, bytes.length)
  })
}

export async function prepareBuffers(): Promise<ResourcePool<Uint8Array>> {
  const pool = new ResourcePool({
    max: 2,
    idleTimeout: '30s',
    create: (): Uint8Array => new Uint8Array(4096),
  })
  await pool.warmup(2)
  pool.resize(4)
  return pool
}
