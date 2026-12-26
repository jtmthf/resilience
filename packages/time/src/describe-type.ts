/** Names a rejected value's type for an error message. */
export function describeType(value: unknown): string {
  return value === null ? 'null' : typeof value
}
