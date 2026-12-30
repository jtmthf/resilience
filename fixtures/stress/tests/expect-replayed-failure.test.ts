import { expect, it } from 'vitest'
import { RETAINED_LIMIT } from '../src/retention.ts'
import { verifyRetained } from '../src/verify.ts'
import { expectReplayedFailure, expectSameFailure } from './expect-replayed-failure.ts'

it('replays a retention failure even when collection leaves two fewer objects alive', async () => {
  let retained = 458
  await expectReplayedFailure(
    {
      name: 'sample',
      description: 'Retains objects after quiescence',
      minimum: 0,
      seed: 7n,
      async run({ trace }) {
        const count = retained
        retained = 456
        await verifyRetained({ trace, probe: { track() {}, countRetained: async () => count } })
        return { operations: 1 }
      },
    },
    /Retained \d+ tracked/,
  )
})

const output = `FAIL sample seed=7
Error: Retained 458 tracked objects after quiescence (limit ${RETAINED_LIMIT})
Trace (last 3 of 3 recorded actions):
  #1 spawn id=1
  #2 join
  #3 retained retained=458 limit=${RETAINED_LIMIT}
Replay: pnpm check:stress sample --seed 7`

it('accepts the unchanged retention report', () => {
  const failure = { ok: false, output }
  expectSameFailure({ first: failure, replay: failure, message: /Retained \d+ tracked/ })
})

it.each([
  { field: 'error', before: 'Error:', after: 'TypeError:' },
  { field: 'limit', before: `(limit ${RETAINED_LIMIT})`, after: `(limit ${RETAINED_LIMIT + 1})` },
  { field: 'seed', before: 'seed=7', after: 'seed=8' },
  { field: 'command', before: '--seed 7', after: '--seed 8' },
  { field: 'action', before: 'spawn', after: 'track' },
  { field: 'order', before: 'spawn id=1\n  #2 join', after: 'join\n  #2 spawn id=1' },
  { field: 'value', before: 'id=1', after: 'id=2' },
  { field: 'trace count alone', before: 'retained=458', after: 'retained=456' },
])('rejects a change to the $field', ({ before, after }) => {
  expect(() =>
    expectSameFailure({
      first: { ok: false, output },
      replay: { ok: false, output: output.replace(before, after) },
      message: /Retained \d+ tracked/,
    }),
  ).toThrow()
})

it('rejects a successful replay', () => {
  expect(() =>
    expectSameFailure({
      first: { ok: false, output },
      replay: { ok: true, output: 'PASS sample seed=7 operations=1 retained=0' },
      message: /Retained \d+ tracked/,
    }),
  ).toThrow()
})

it('rejects counts at the limit even when both reports agree', () => {
  const failure = { ok: false, output: output.replaceAll('458', String(RETAINED_LIMIT)) }
  expect(() =>
    expectSameFailure({ first: failure, replay: failure, message: /Retained \d+ tracked/ }),
  ).toThrow()
})

it('compares the whole trace for unrelated failures', () => {
  const other = output.replace(
    `Retained 458 tracked objects after quiescence (limit ${RETAINED_LIMIT})`,
    'Lost a child',
  )
  expect(() =>
    expectSameFailure({
      first: { ok: false, output: other },
      replay: { ok: false, output: other.replace('retained=458', 'retained=456') },
      message: /Lost a child/,
    }),
  ).toThrow()
})
