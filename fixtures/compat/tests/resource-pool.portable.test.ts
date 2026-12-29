import { expect, it } from '@fixture/test-runner'
import { copyChunk } from './resource-pool-example.ts'

it('keeps returned bytes independent of later borrowers', async () => {
  const first = await copyChunk(Uint8Array.of(1, 2))
  await copyChunk(Uint8Array.of(3))
  expect([...first]).toEqual([1, 2])
})
