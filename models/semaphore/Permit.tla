------------------------------- MODULE Permit -------------------------------
\* FIFO weighted semaphore with revocable reservations, resizing and closure.
\* Each action is one synchronous turn, so other callers interleave only between actions.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Tasks,       \* Callers. Each has at most one request or permit at a time.
  Capacities,  \* Capacities that resizing can choose. One element fixes the capacity.
  Weights,     \* Weights a request can choose. {1} gives unit permits.
  Bug          \* "none", or the rule to break. See the uses below.

VARIABLES
  capacity,
  used,    \* The counter an implementation keeps, checked against the callers' states.
  queue,   \* Waiting tasks in arrival order.
  st,      \* Each task's progress through acquisition.
  weight,  \* Weight requested or owned by each task, otherwise 0.
  closed

vars == <<capacity, used, queue, st, weight, closed>>

\* idle -> waiting -> reserved -> fulfilled -> holding -> released -> idle
\* "fulfilled" means that the promise has resolved but the caller has yet to resume.
States == {"idle", "waiting", "reserved", "fulfilled", "holding", "released"}
Pending == {"waiting", "reserved"}
Owned == {"fulfilled", "holding"}

ASSUME /\ Capacities \subseteq Nat /\ Weights \subseteq Nat \ {0}
       /\ \A w \in Weights : \E c \in Capacities : w <= c

RECURSIVE Sum(_, _)
Sum(f, S) == IF S = {} THEN 0 ELSE LET t == CHOOSE t \in S : TRUE IN f[t] + Sum(f, S \ {t})
Range(q) == {q[i] : i \in DOMAIN q}
Without(q, t) == SelectSeq(q, LAMBDA u : u # t)

Init == /\ capacity \in Capacities
        /\ used = 0
        /\ queue = <<>>
        /\ st = [t \in Tasks |-> "idle"]
        /\ weight = [t \in Tasks |-> 0]
        /\ closed = FALSE

-----------------------------------------------------------------------------
\* Reserve capacity for as many waiters as fit, in arrival order, stopping at the first that does not.
Settle(c, u, q, s) ==
  LET Load(n) == u + Sum(weight, {q[i] : i \in 1..n})
      n == CHOOSE n \in 0..Len(q) : /\ n = 0 \/ Load(n) <= c
                                    /\ n = Len(q) \/ Load(n + 1) > c \/ (Bug = "grantOne" /\ n = 1)
      Lighter == {i \in DOMAIN q : u + weight[q[i]] <= c}
      Skip(i) == /\ used' = u + weight[q[i]]
                 /\ queue' = Without(q, q[i])
                 /\ st' = [s EXCEPT ![q[i]] = "reserved"]
  IN  IF Bug = "skipHead" /\ n = 0 /\ Lighter # {}
      THEN Skip(CHOOSE i \in Lighter : \A j \in Lighter : i <= j)
      ELSE /\ used' = Load(n)
           /\ queue' = SubSeq(q, n + 1, Len(q))
           /\ st' = [t \in Tasks |-> IF \E i \in 1..n : q[i] = t THEN "reserved" ELSE s[t]]

Fits(w) == used + w <= capacity /\ (queue = <<>> \/ Bug = "barge")

Take(t, w, state) == /\ used' = used + w
                     /\ st' = [st EXCEPT ![t] = state]
                     /\ UNCHANGED queue

Request(t, w) == /\ st[t] = "idle" /\ ~closed
                 /\ weight' = [weight EXCEPT ![t] = w]
                 /\ UNCHANGED <<capacity, closed>>

\* An immediate acquisition returns a fulfilled promise. Otherwise the caller queues.
Acquire(t, w) == /\ Request(t, w)
                 /\ IF Fits(w) THEN Take(t, w, "fulfilled")
                    ELSE /\ queue' = Append(queue, t)
                         /\ st' = [st EXCEPT ![t] = "waiting"]
                         /\ UNCHANGED used

\* Contention returns undefined and changes nothing.
TryAcquire(t, w) == Request(t, w) /\ Fits(w) /\ Take(t, w, "holding")

Fulfill(t) == /\ st[t] = "reserved"
              /\ st' = [st EXCEPT ![t] = "fulfilled"]
              /\ UNCHANGED <<capacity, used, queue, weight, closed>>

Resume(t) == /\ st[t] = "fulfilled"
             /\ st' = [st EXCEPT ![t] = "holding"]
             /\ UNCHANGED <<capacity, used, queue, weight, closed>>

\* End t's request or permit, return `returned` units and reconsider the queue.
Leave(t, returned, state) ==
  /\ weight' = [weight EXCEPT ![t] = 0]
  /\ Settle(capacity, used - returned, queue, [st EXCEPT ![t] = state])
  /\ UNCHANGED <<capacity, closed>>

\* Interrupting an owner changes nothing, so it needs no action.
Interrupt(t) ==
  \/ /\ st[t] = "waiting"
     /\ weight' = [weight EXCEPT ![t] = 0]
     /\ LET s == [st EXCEPT ![t] = "idle"] IN
        IF Bug = "strandNext" THEN queue' = Without(queue, t) /\ st' = s /\ UNCHANGED used
        ELSE Settle(capacity, used, Without(queue, t), s)
     /\ UNCHANGED <<capacity, closed>>
  \/ st[t] = "reserved" /\ Leave(t, IF Bug = "loseGrant" THEN 0 ELSE weight[t], "idle")
  \/ st[t] = "fulfilled" /\ Bug = "revokeOwner" /\ Leave(t, weight[t], "idle")

Release(t) == st[t] = "holding" /\ Leave(t, weight[t], "released")

\* Disposal ends the permit's lexical scope. It releases only if the caller has not.
Dispose(t) ==
  \/ st[t] = "holding" /\ Leave(t, weight[t], "idle")
  \/ st[t] = "released" /\ Leave(t, IF Bug = "releaseTwice" /\ used > 0 THEN 1 ELSE 0, "idle")

\* The "resizeRevokes" bug.
RevokeReserved ==
  /\ used' = used - Sum(weight, {t \in Tasks : st[t] = "reserved"})
  /\ st' = [t \in Tasks |-> IF st[t] = "reserved" THEN "idle" ELSE st[t]]
  /\ weight' = [t \in Tasks |-> IF st[t] = "reserved" THEN 0 ELSE weight[t]]

Resize(c) == /\ ~closed /\ c # capacity
             /\ capacity' = c
             /\ CASE Bug = "resizeRevokes" /\ c < capacity -> RevokeReserved /\ UNCHANGED queue
                  [] Bug = "strandGrowth" -> UNCHANGED <<used, queue, st, weight>>
                  [] OTHER -> Settle(c, used, queue, st) /\ UNCHANGED weight
             /\ UNCHANGED closed

\* Closing rejects waiters and reclaims reservations. Owners keep their permits.
Close == /\ ~closed
         /\ closed' = TRUE
         /\ queue' = <<>>
         /\ used' = used - Sum(weight, {t \in Tasks : st[t] = "reserved"})
         /\ st' = [t \in Tasks |-> IF st[t] \in Pending THEN "idle" ELSE st[t]]
         /\ weight' = [t \in Tasks |-> IF st[t] \in Pending THEN 0 ELSE weight[t]]
         /\ UNCHANGED capacity

Next == \/ \E t \in Tasks : \/ \E w \in Weights : Acquire(t, w) \/ TryAcquire(t, w)
                            \/ Fulfill(t) \/ Resume(t) \/ Interrupt(t)
                            \/ Release(t) \/ Dispose(t)
        \/ \E c \in Capacities : Resize(c)
        \/ Close

\* The host keeps running microtasks and every owner eventually finishes.
\* Nothing obliges a caller to request, a wait to be interrupted or an operator to resize or close.
Fairness == \A t \in Tasks : /\ WF_vars(Fulfill(t))
                             /\ WF_vars(Resume(t))
                             /\ WF_vars(Release(t) \/ Dispose(t))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

Available == IF used >= capacity THEN 0 ELSE capacity - used

TypeOK == /\ capacity \in Capacities /\ used \in Nat /\ closed \in BOOLEAN
          /\ st \in [Tasks -> States] /\ weight \in [Tasks -> Weights \cup {0}]
          /\ Range(queue) = {t \in Tasks : st[t] = "waiting"}
          /\ Len(queue) = Cardinality(Range(queue))

\* The counter equals the reserved and owned weight, so nothing leaks or is returned twice.
Conserved == used = Sum(weight, {t \in Tasks : st[t] \in Owned \cup {"reserved"}})

\* The original #140 check, for unit weights.
NoIdlePermit == Available > 0 => queue = <<>>

\* Its weighted form: only a head too heavy for the available capacity can wait.
NoStrandedHead == queue = <<>> \/ weight[Head(queue)] > Available

\* Resizing can overcommit the semaphore but admission never does.
NoOveradmission == [][used' > used => used' <= capacity']_vars

\* Capacity goes to a request only once everyone ahead of it has left the queue.
ArrivalOrder ==
  [][\A i \in DOMAIN queue, t \in Tasks :
       /\ st[t] \in {"idle", "waiting"} /\ st'[t] \in Owned \cup {"reserved"}
       /\ \A j \in 1..i : queue[j] # t
       => st'[queue[i]] # "waiting"]_vars

\* Only its owner can end ownership.
OwnershipKept ==
  [][\A t \in Tasks : st[t] \in Owned /\ st'[t] \notin Owned => Release(t) \/ Dispose(t)]_vars

\* Resizing keeps reservations as well as owners.
ResizeRevokesNothing ==
  [][capacity' # capacity => \A t \in Tasks : st[t] \in Owned \cup {"reserved"} => st'[t] = st[t]]_vars

\* Expected to fail, which shows that overcommitment is explored.
NeverOvercommitted == used <= capacity

\* Liveness

\* Every wait ends in ownership or interruption if no head stays too heavy for the capacity forever.
Served == []<>(queue = <<>> \/ weight[Head(queue)] <= capacity)
          => \A t \in Tasks : (st[t] = "waiting") ~> (st[t] \notin Pending)
=============================================================================
