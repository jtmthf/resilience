// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.

/** Marks a prototype, so subclasses inherit the identifier and instances stay clean. */
export function identify(prototype: object, identifier: symbol): void {
  Object.defineProperty(prototype, identifier, { value: true })
}

export function hasIdentifier(value: unknown, identifier: symbol): boolean {
  return typeof value === 'object' && value !== null && identifier in value
}
