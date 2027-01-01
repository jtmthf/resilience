import { checkInteger, LinkedQueue, type Linked } from '@resiliencejs/sync/internal'
import type { FairGroups } from './order.js'

const SHARE_RANGE = { name: 'Share', min: 1, max: Number.MAX_SAFE_INTEGER } as const

/** The values of one group, for as long as it has any. */
export class Group<Contents> implements Linked<Group<Contents>> {
  readonly key: unknown
  /** The weight that each turn is worth. */
  readonly share: number
  readonly contents: Contents
  /** Values that belong to the group. */
  size = 0
  /** The weight that the group can still deliver in its turn, or saved up for later ones. */
  credit = 0
  previous: Group<Contents> | undefined = undefined
  next: Group<Contents> | undefined = undefined

  constructor(key: unknown, { share, contents }: { share: number; contents: Contents }) {
    this.key = key
    this.share = share
    this.contents = contents
  }
}

/** Which group delivers next. Nothing changes until {@link Fairness.charge}. */
export interface Award<Contents> {
  readonly group: Group<Contents>
  /** How many turns of the group begin before it can pay for its value. Zero while its turn goes on. */
  readonly turns: number
  /** How many values were charged before the award. */
  readonly charges: number
  /** The groups that could deliver. Undefined if all could, or if no turn begins. */
  readonly candidates?: ReadonlySet<Group<Contents>> | undefined
}

/**
 * Weighted deficit round robin. The groups that have values take turns. A turn adds
 * the share of the group to its credit, and lasts for as long as the credit covers the
 * weight of the next value. What is left counts towards later turns, unless the group
 * was held back in its turn. A group without values is forgotten along with its credit.
 */
export class Fairness<T, Contents> {
  readonly #fairBy: FairGroups<T>['fairBy']
  readonly #share: FairGroups<T>['share']
  readonly #contents: () => Contents
  readonly #groups = new Map<unknown, Group<Contents>>()
  /** In the order of their turns. The first has the current turn or, if that has not begun, the next. */
  readonly #ring = new LinkedQueue<Group<Contents>>()
  #inTurn = false
  #charges = 0

  /** `contents` creates what a new group holds. */
  constructor({ fairBy, share }: FairGroups<T>, contents: () => Contents) {
    this.#fairBy = fairBy
    this.#share = share
    this.#contents = contents
  }

  /** The number of groups that have values. */
  get size(): number {
    return this.#groups.size
  }

  /**
   * Counts a value towards its group, until {@link leave}. A new group takes its turn after all others.
   *
   * @throws whatever `fairBy` or `share` throws, or an error if the group is a promise or the share is invalid. Nothing changed then.
   */
  join(value: T): Group<Contents> {
    const fairBy = this.#fairBy
    const key = fairBy(value)
    // Each promise would be a group of its own.
    if (key instanceof Promise) throw new TypeError('Expected order.fairBy to answer synchronously')
    let group = this.#groups.get(key)
    if (group === undefined) {
      const shareOf = this.#share
      const share = shareOf?.(value) ?? 1
      if (shareOf !== undefined) checkInteger(share, SHARE_RANGE)
      group = new Group(key, { share, contents: this.#contents() })
      this.#groups.set(key, group)
      this.#ring.push(group)
    }
    group.size++
    return group
  }

  /** Forgets the group with its last value. */
  leave(group: Group<Contents>): void {
    if (--group.size > 0) return
    if (this.#ring.first === group) this.#inTurn = false
    this.#ring.delete(group)
    this.#groups.delete(group.key)
  }

  /**
   * Finds the group that can pay for its next value first. `weigh` returns the weight of
   * that value, or undefined if the group cannot deliver any now. It is called at most
   * once for each group, in the order of their turns.
   */
  award(weigh: (group: Group<Contents>) => number | undefined): Award<Contents> | undefined {
    const { first } = this.#ring
    if (first === undefined) return undefined
    let group: Group<Contents> | undefined = first
    let weightOfFirst: number | undefined
    if (this.#inTurn) {
      weightOfFirst = weigh(first)
      if (weightOfFirst !== undefined && weightOfFirst <= first.credit) {
        return { group: first, turns: 0, charges: this.#charges }
      }
      group = first.next
    }
    let best: Group<Contents> | undefined
    let fewest = Infinity
    for (; group !== undefined; group = group.next) {
      const turns = turnsUntil(group, weigh(group))
      if (turns >= fewest) continue
      best = group
      fewest = turns
      // No other group can take fewer.
      if (turns === 1) break
    }
    // Its turn is over, so it is the last to have another.
    if (this.#inTurn && turnsUntil(first, weightOfFirst) < fewest) {
      best = first
      fewest = turnsUntil(first, weightOfFirst)
    }
    return best && { group: best, turns: fewest, charges: this.#charges }
  }

  /** Whether no value was charged since the award. Afterwards, another group can be next. */
  isCurrent({ charges }: Award<Contents>): boolean {
    return charges === this.#charges
  }

  /**
   * Begins the turns of an award and charges its group for the value that it delivers.
   * The award has to be {@link isCurrent | current} and the group still has to have that
   * value. Others can have come and gone since.
   */
  charge(award: Award<Contents>, weight: number): void {
    if (award.turns > 0) this.#advance(award)
    award.group.credit -= weight
    this.#charges++
  }

  /** Lets every candidate have as many turns as the winner, but those behind it one fewer. */
  #advance({ group: winner, turns, candidates }: Award<Contents>): void {
    const ring = this.#ring
    if (this.#inTurn) {
      // It can still have more than the next value weighs. Saving that up would add to it each time.
      if (ring.first !== undefined && candidates?.has(ring.first) === false) ring.first.credit = 0
      this.#rotate()
    }
    let begun = turns
    for (let group = ring.first; group !== undefined && begun > 0; group = group.next) {
      if (candidates?.has(group) !== false) group.credit += begun * group.share
      if (group === winner) begun--
    }
    while (ring.first !== winner) this.#rotate()
    this.#inTurn = true
  }

  #rotate(): void {
    const { first } = this.#ring
    if (first === undefined) return
    this.#ring.delete(first)
    this.#ring.push(first)
  }
}

/** How many turns of the group have to begin before its credit covers the weight, at least one. */
function turnsUntil(
  { credit, share }: Pick<Group<unknown>, 'credit' | 'share'>,
  weight: number | undefined,
): number {
  if (weight === undefined) return Infinity
  const missing = weight - credit
  if (missing <= share) return 1
  // Dividing a multiple of the share is exact, however large it is.
  const rest = missing % share
  return (missing - rest) / share + (rest === 0 ? 0 : 1)
}
