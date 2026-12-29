import { expect, it } from '@fixture/test-runner'
import { copyChunk, prepareBuffers } from './resource-pool-example.ts'

it('keeps returned bytes independent of later borrowers', async () => {
  const first = await copyChunk(Uint8Array.of(1, 2))
  await copyChunk(Uint8Array.of(3))
  expect([...first]).toEqual([1, 2])
})

it('prepares two buffers with room to grow', async () => {
  const pool = await prepareBuffers()
  try {
    expect(pool.capacity).toBe(4)
    expect(pool.idle).toBe(2)
    expect(await pool.use((buffer) => buffer.byteLength)).toBe(4096)
  } finally {
    await pool.close()
  }
})
