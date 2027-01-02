/**
 * Whether no request of a model waits, has a reservation or owns anything. A property that winds down can
 * stop after one full round in this state. Repeating its checks would take most of the test's time.
 */
export function allEnded(requests: readonly { readonly state: string }[]): boolean {
  return requests.every(({ state }) => !['waiting', 'reserved', 'owned'].includes(state))
}
