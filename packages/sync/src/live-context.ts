import type { CancellationScope } from '@resiliencejs/cancellation'

/** What work can read of the scope that it runs in. */
type ScopeMembers = Pick<CancellationScope, 'signal' | 'deadline'>

const READ_SCOPE: unique symbol = Symbol('readScope')

interface Source<Member extends keyof ScopeMembers> {
  readonly [READ_SCOPE]: () => Pick<ScopeMembers, Member>
}

// Work can copy its context into other options, as in `fetch(url, { ...context })`, so each member
// belongs to the context itself. Every context shares these getters, which keeps it cheap to
// collect (ADR 0034). A symbol, unlike a private field, also works through a `Proxy`.
const SIGNAL: PropertyDescriptor = {
  configurable: true,
  enumerable: true,
  get(this: Source<'signal'>): ScopeMembers['signal'] {
    return this[READ_SCOPE]().signal
  },
}
const DEADLINE: PropertyDescriptor = {
  configurable: true,
  enumerable: true,
  get(this: Source<'deadline'>): ScopeMembers['deadline'] {
    return this[READ_SCOPE]().deadline
  },
}

class SignalContext implements Pick<ScopeMembers, 'signal'> {
  declare readonly signal: ScopeMembers['signal']
  readonly [READ_SCOPE]: () => Pick<ScopeMembers, 'signal'>

  constructor(readScope: () => Pick<ScopeMembers, 'signal'>) {
    this[READ_SCOPE] = readScope
    Object.defineProperty(this, 'signal', SIGNAL)
  }
}

class ScopeContext implements ScopeMembers {
  declare readonly signal: ScopeMembers['signal']
  declare readonly deadline: ScopeMembers['deadline']
  readonly [READ_SCOPE]: () => ScopeMembers

  constructor(readScope: () => ScopeMembers) {
    this[READ_SCOPE] = readScope
    Object.defineProperty(this, 'signal', SIGNAL)
    Object.defineProperty(this, 'deadline', DEADLINE)
  }
}

/** Reads the signal of a scope on demand, because most work never does. */
export function createSignalContext(
  readScope: () => Pick<ScopeMembers, 'signal'>,
): Pick<ScopeMembers, 'signal'> {
  return new SignalContext(readScope)
}

/** Reads the signal and deadline of a scope on demand. */
export function createScopeContext(readScope: () => ScopeMembers): ScopeMembers {
  return new ScopeContext(readScope)
}
