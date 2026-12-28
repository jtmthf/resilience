import { expect, it } from '@fixture/test-runner'
import { Account } from './mutex-example.ts'

/** An account whose saves wait for `saving`, if given. */
function open(initial: number, saving?: Promise<void>) {
  const saved: number[] = []
  let balance = initial
  const account = new Account({
    load: () => Promise.resolve(balance),
    async save(next) {
      await saving
      balance = next
      saved.push(next)
    },
  })
  return { account, saved }
}

it('applies concurrent updates in arrival order without losing any', async () => {
  const { account, saved } = open(100)
  const balances = await Promise.all([
    account.deposit(50),
    account.withdraw(30),
    account.deposit(5),
  ])
  expect(balances).toEqual([150, 120, 125])
  expect(saved).toEqual([150, 120, 125])
})

it('reports a refused withdrawal and continues with the next update', async () => {
  const { account, saved } = open(20)
  const refused = account.withdraw(50)
  const next = account.deposit(5)
  await expect(refused).rejects.toBeInstanceOf(RangeError)
  expect(await next).toBe(25)
  expect(saved).toEqual([25])
})

it('finishes an update that has started and skips one that is interrupted while waiting', async () => {
  const saving = Promise.withResolvers<void>()
  const { account, saved } = open(100, saving.promise)
  const controller = new AbortController()
  const { signal } = controller
  const started = account.deposit(50, { signal })
  const skipped = account.deposit(1_000, { signal })
  const last = account.withdraw(30)
  controller.abort('stopped')
  await expect(skipped).rejects.toBe('stopped')
  // The first save is still pending, so nothing else has read the balance.
  expect(saved).toEqual([])
  saving.resolve()
  expect(await started).toBe(150)
  expect(await last).toBe(120)
  expect(saved).toEqual([150, 120])
})

it('skips interest while an update is in progress and adds it afterwards', async () => {
  const { account } = open(100)
  const deposit = account.deposit(100)
  expect(await account.tryAddInterest(0.05)).toBeUndefined()
  expect(await deposit).toBe(200)
  expect(await account.tryAddInterest(0.05)).toBe(210)
  // The block released the lock, so later updates proceed.
  expect(await account.deposit(1)).toBe(211)
})
