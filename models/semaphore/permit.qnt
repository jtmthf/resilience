// The Quint side of the comparison in ADR 0028. A frozen snapshot, not checked in CI.
module permit {
  const TASKS: Set[str]
  const CAPACITIES: Set[int]
  const WEIGHTS: Set[int]
  const BUG: str

  type Status = Idle | Waiting | Reserved | Fulfilled | Holding | Released

  type Semaphore = {
    capacity: int,
    used: int,
    queue: List[str],
    st: str -> Status,
    weight: str -> int,
    closed: bool,
  }

  // One variable, because fairness operators take a set of variables of one type.
  var s: Semaphore

  pure def isPending(status: Status): bool = status.in(Set(Waiting, Reserved))
  pure def isOwned(status: Status): bool = status.in(Set(Fulfilled, Holding))
  pure def isCounted(status: Status): bool = status == Reserved or isOwned(status)
  pure def without(q: List[str], t: str): List[str] = q.select(u => u != t)
  pure def sumWeights(m: Semaphore, ts: Set[str]): int = ts.fold(0, (sum, t) => sum + m.weight.get(t))

  // Reserve capacity in arrival order. A head that does not fit stays at the head and blocks the rest.
  pure def settle(m: Semaphore): Semaphore =
    m.queue.foldl(m, (acc, t) =>
      if (acc.queue.head() == t and acc.used + acc.weight.get(t) <= acc.capacity)
        { ...acc,
          used: acc.used + acc.weight.get(t),
          queue: acc.queue.tail(),
          st: acc.st.set(t, Reserved) }
      else acc)

  pure def fits(m: Semaphore, w: int): bool =
    m.used + w <= m.capacity and (m.queue == [] or BUG == "barge")

  pure def take(m: Semaphore, t: str, w: int, status: Status): Semaphore =
    { ...m, used: m.used + w, weight: m.weight.set(t, w), st: m.st.set(t, status) }

  // End t's request or permit, return units and reconsider the queue.
  pure def leave(m: Semaphore, t: str, returned: int, status: Status): Semaphore =
    settle({ ...m, used: m.used - returned, weight: m.weight.set(t, 0), st: m.st.set(t, status) })

  action init = {
    nondet c = CAPACITIES.oneOf()
    s' = {
      capacity: c,
      used: 0,
      queue: [],
      st: TASKS.mapBy(_ => Idle),
      weight: TASKS.mapBy(_ => 0),
      closed: false,
    }
  }

  action acquire(t: str, w: int): bool = all {
    s.st.get(t) == Idle,
    not(s.closed),
    s' = if (fits(s, w)) take(s, t, w, Fulfilled)
         else { ...s, queue: s.queue.append(t), weight: s.weight.set(t, w), st: s.st.set(t, Waiting) },
  }

  action tryAcquire(t: str, w: int): bool = all {
    s.st.get(t) == Idle,
    not(s.closed),
    fits(s, w),
    s' = take(s, t, w, Holding),
  }

  action fulfill(t: str): bool = all {
    s.st.get(t) == Reserved,
    s' = { ...s, st: s.st.set(t, Fulfilled) },
  }

  action resume(t: str): bool = all {
    s.st.get(t) == Fulfilled,
    s' = { ...s, st: s.st.set(t, Holding) },
  }

  action interruptWaiting(t: str): bool = all {
    s.st.get(t) == Waiting,
    val left = { ...s, queue: s.queue.without(t), weight: s.weight.set(t, 0), st: s.st.set(t, Idle) }
    s' = if (BUG == "strandNext") left else settle(left),
  }

  action interruptReserved(t: str): bool = all {
    s.st.get(t) == Reserved,
    s' = leave(s, t, if (BUG == "loseGrant") 0 else s.weight.get(t), Idle),
  }

  action interruptFulfilled(t: str): bool = all {
    BUG == "revokeOwner",
    s.st.get(t) == Fulfilled,
    s' = leave(s, t, s.weight.get(t), Idle),
  }

  action release(t: str): bool = all {
    s.st.get(t) == Holding,
    s' = leave(s, t, s.weight.get(t), Released),
  }

  action dispose(t: str): bool = all {
    s.st.get(t).in(Set(Holding, Released)),
    s' = leave(s, t,
      if (s.st.get(t) == Holding) s.weight.get(t)
      else if (BUG == "releaseTwice" and s.used > 0) 1
      else 0,
      Idle),
  }

  pure def revokeReserved(m: Semaphore): Semaphore = { ...m,
    used: m.used - m.sumWeights(TASKS.filter(t => m.st.get(t) == Reserved)),
    st: TASKS.mapBy(t => if (m.st.get(t) == Reserved) Idle else m.st.get(t)),
    weight: TASKS.mapBy(t => if (m.st.get(t) == Reserved) 0 else m.weight.get(t)),
  }

  action resize(c: int): bool = all {
    not(s.closed),
    c != s.capacity,
    s' = if (BUG == "resizeRevokes" and c < s.capacity) { ...revokeReserved(s), capacity: c }
         else settle({ ...s, capacity: c }),
  }

  action close = all {
    not(s.closed),
    s' = { ...s,
      closed: true,
      queue: [],
      used: s.used - s.sumWeights(TASKS.filter(t => s.st.get(t) == Reserved)),
      st: TASKS.mapBy(t => if (isPending(s.st.get(t))) Idle else s.st.get(t)),
      weight: TASKS.mapBy(t => if (isPending(s.st.get(t))) 0 else s.weight.get(t)),
    },
  }

  action step = {
    nondet t = TASKS.oneOf()
    nondet w = WEIGHTS.oneOf()
    nondet c = CAPACITIES.oneOf()
    any {
      acquire(t, w),
      tryAcquire(t, w),
      fulfill(t),
      resume(t),
      interruptWaiting(t),
      interruptReserved(t),
      interruptFulfilled(t),
      release(t),
      dispose(t),
      resize(c),
      close,
    }
  }

  val available = if (s.used >= s.capacity) 0 else s.capacity - s.used

  val conserved = s.used == s.sumWeights(TASKS.filter(t => isCounted(s.st.get(t))))
  val noIdlePermit = available > 0 implies s.queue == []
  val noStrandedHead = s.queue == [] or s.weight.get(s.queue.head()) > available
  val neverOvercommitted = s.used <= s.capacity

  temporal noOveradmission = always(
    (next(s.used) > s.used implies next(s.used) <= next(s.capacity)).orKeep(Set(s))
  )

  // next() rejects a value bound by an outer quantifier over s, so this ranges over tasks.
  temporal arrivalOrder = always(
    tuples(TASKS, TASKS).forall(((t, u)) =>
      and {
        s.st.get(t).in(Set(Idle, Waiting)),
        isCounted(next(s.st.get(t))),
        s.queue.indices().exists(i => s.queue[i] == u and 0.to(i).forall(j => s.queue[j] != t)),
      } implies next(s.st.get(u)) != Waiting
    ).orKeep(Set(s))
  )

  temporal ownershipKept = always(
    TASKS.forall(t =>
      (isOwned(s.st.get(t)) and not(isOwned(next(s.st.get(t))))) implies (release(t) or dispose(t))
    ).orKeep(Set(s))
  )

  temporal resizeRevokesNothing = always(
    (next(s.capacity) != s.capacity implies
      TASKS.forall(t => isCounted(s.st.get(t)) implies next(s.st.get(t)) == s.st.get(t))
    ).orKeep(Set(s))
  )

  temporal fairness = TASKS.forall(t => and {
    fulfill(t).weakFair(Set(s)),
    resume(t).weakFair(Set(s)),
    (release(t) or dispose(t)).weakFair(Set(s)),
  })

  temporal served = (fairness and always(eventually(s.queue == [] or s.weight.get(s.queue.head()) <= s.capacity))) implies
    TASKS.forall(t => (s.st.get(t) == Waiting) leadsTo (not(isPending(s.st.get(t)))))
}

module unit {
  import permit(TASKS = Set("a", "b", "c", "d"), CAPACITIES = Set(2), WEIGHTS = Set(1), BUG = "none").*
}

module weighted {
  import permit(TASKS = Set("a", "b", "c"), CAPACITIES = Set(0, 1, 2), WEIGHTS = Set(1, 2), BUG = "none").*
}

module loseGrant {
  import permit(TASKS = Set("a", "b", "c"), CAPACITIES = Set(2), WEIGHTS = Set(1), BUG = "loseGrant").*
}

module strandNext {
  import permit(TASKS = Set("a", "b", "c"), CAPACITIES = Set(0, 1, 2), WEIGHTS = Set(1, 2), BUG = "strandNext").*
}

module barge {
  import permit(TASKS = Set("a", "b", "c"), CAPACITIES = Set(0, 1, 2), WEIGHTS = Set(1, 2), BUG = "barge").*
}

module revokeOwner {
  import permit(TASKS = Set("a", "b", "c"), CAPACITIES = Set(0, 1, 2), WEIGHTS = Set(1, 2), BUG = "revokeOwner").*
}

module releaseTwice {
  import permit(TASKS = Set("a", "b", "c"), CAPACITIES = Set(0, 1, 2), WEIGHTS = Set(1, 2), BUG = "releaseTwice").*
}

module resizeRevokes {
  import permit(TASKS = Set("a", "b", "c"), CAPACITIES = Set(0, 1, 2), WEIGHTS = Set(1, 2), BUG = "resizeRevokes").*
}
