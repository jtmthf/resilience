import { expect, it } from '@fixture/test-runner'
import { Accounts } from './keyed-mutex-example.ts'

/** Accounts of which loading `slow` waits for `loading`, if given. */
function open(initial: Record<string, number>, loading?: Promise<void>) {
  const balances = new Map(Object.entries(initial))
  const accounts = new Accounts({
    async load(id) {
      if (id === 'slow') await loading
      return balances.get(id) ?? 0
    },
    save(changes) {
      for (const [id, balance] of changes) balances.set(id, balance)
      return Promise.resolve()
    },
  })
  return { accounts, balances: () => Object.fromEntries(balances) }
}

it('loses no concurrent update to an account', async () => {
  const { accounts, balances } = open({ ada: 100, bob: 0 })
  await Promise.all([
    accounts.deposit({ to: 'ada', amount: 50 }),
    accounts.deposit({ to: 'bob', amount: 5 }),
    accounts.deposit({ to: 'ada', amount: 7 }),
  ])
  expect(balances()).toEqual({ ada: 157, bob: 5 })
})

it('updates other accounts while one is slow', async () => {
  const loading = Promise.withResolvers<void>()
  const { accounts, balances } = open({ slow: 1, bob: 0 }, loading.promise)
  const slow = accounts.deposit({ to: 'slow', amount: 1 })
  await accounts.deposit({ to: 'bob', amount: 5 })
  expect(balances()).toEqual({ slow: 1, bob: 5 })
  expect(accounts.activeAccounts).toBe(1)
  loading.resolve()
  await slow
  expect(balances()).toEqual({ slow: 2, bob: 5 })
  expect(accounts.activeAccounts).toBe(0)
})

it('completes opposite transfers, because both take the accounts in the same order', async () => {
  const { accounts, balances } = open({ ada: 100, bob: 100 })
  await Promise.all([
    accounts.transfer({ from: 'ada', to: 'bob', amount: 30 }),
    accounts.transfer({ from: 'bob', to: 'ada', amount: 5 }),
  ])
  expect(balances()).toEqual({ ada: 75, bob: 125 })
})

it('frees both accounts after a refused or interrupted transfer', async () => {
  const loading = Promise.withResolvers<void>()
  const { accounts, balances } = open({ ada: 10, slow: 0 }, loading.promise)
  const deposit = accounts.deposit({ to: 'slow', amount: 1 })
  const controller = new AbortController()
  // It holds the first account while it waits for the slow one.
  const transfer = accounts.transfer(
    { from: 'ada', to: 'slow', amount: 5 },
    { signal: controller.signal },
  )
  controller.abort('stopped')
  await expect(transfer).rejects.toBe('stopped')
  await accounts.deposit({ to: 'ada', amount: 1 })
  loading.resolve()
  await deposit
  await expect(accounts.transfer({ from: 'ada', to: 'slow', amount: 50 })).rejects.toBeInstanceOf(
    RangeError,
  )
  await accounts.transfer({ from: 'ada', to: 'slow', amount: 5 })
  expect(balances()).toEqual({ ada: 6, slow: 6 })
})
