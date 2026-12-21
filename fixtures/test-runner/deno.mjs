export { expect } from 'expect'
let prefix = ''
export function describe(name, register) {
  const previous = prefix
  prefix += name + ' > '
  register()
  prefix = previous
}
export function it(name, test) {
  Deno.test(prefix + name, () => test())
}
it.each = (rows) => (name, test) =>
  rows.forEach((row, i) => it(name + ' #' + i, () => test(...(Array.isArray(row) ? row : [row]))))
