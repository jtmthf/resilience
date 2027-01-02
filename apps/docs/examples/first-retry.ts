import { retry } from '@resiliencejs/policies/next'
import { fetchCustomer } from './customers.ts'

const customer = await retry().run(() => fetchCustomer('42'))
console.log(customer.name)
