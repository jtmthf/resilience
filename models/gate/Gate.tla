-------------------------------- MODULE Gate --------------------------------
\* Weighted FIFO admission with limits on who waits. It adds refusals to the semaphore's handoff.
\* Each action is one synchronous turn, so other callers interleave only between actions.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Tasks,      \* Callers. Each has at most one request or permit at a time.
  Capacity,   \* The concurrency of the gate.
  Weights,    \* Weights a request can choose, each at most Capacity.
  MaxCount,   \* The most requests that wait.
  MaxWeight,  \* The most weight that waits.
  Bug         \* "none", or the rule to break. See the uses below.

VARIABLES
  used,    \* The counter an implementation keeps, checked against the callers' states.
  queue,   \* Waiting tasks in arrival order.
  st,      \* Each task's progress through admission.
  weight,  \* Weight requested or owned by each task, otherwise 0.
  late,    \* Whether the time of a pending request ran out without anyone noticing yet.
  out,     \* How each task's latest request ended.
  closed

vars == <<used, queue, st, weight, late, out, closed>>

\* idle -> joining -> waiting -> reserved -> fulfilled -> holding -> released -> idle
\* "joining" has decided to wait, but reads the clock of the caller before it joins the line.
\* "fulfilled" means that the promise has resolved but the caller has yet to resume.
Pending == {"joining", "waiting", "reserved"}
Owned == {"fulfilled", "holding"}
States == {"idle", "released"} \cup Pending \cup Owned
Outcomes == {"none", "admitted", "interrupted", "closed", "full"}

ASSUME /\ Capacity \in Nat \ {0} /\ MaxCount \in Nat /\ MaxWeight \in Nat
       /\ Weights \subseteq 1..Capacity

RECURSIVE Sum(_, _)
Sum(f, S) == IF S = {} THEN 0 ELSE LET t == CHOOSE t \in S : TRUE IN f[t] + Sum(f, S \ {t})
Range(q) == {q[i] : i \in DOMAIN q}
Without(q, t) == SelectSeq(q, LAMBDA u : u # t)

Init == /\ used = 0
        /\ queue = <<>>
        /\ st = [t \in Tasks |-> "idle"]
        /\ weight = [t \in Tasks |-> 0]
        /\ late = [t \in Tasks |-> FALSE]
        /\ out = [t \in Tasks |-> "none"]
        /\ closed = FALSE

-----------------------------------------------------------------------------
Fits(w) == used + w <= Capacity /\ (queue = <<>> \/ Bug = "barge")
HasRoom(w) == /\ Len(queue) < MaxCount \/ Bug = "ignoreCount"
              /\ Sum(weight, Range(queue)) + w <= MaxWeight \/ Bug = "ignoreWeight"

\* Select as many waiting requests as fit, in arrival order, and reserve their capacity.
Select(u, q, s) ==
  LET Load(n) == u + Sum(weight, {q[i] : i \in 1..n})
      n == CHOOSE n \in 0..Len(q) : /\ n = 0 \/ Load(n) <= Capacity
                                    /\ n = Len(q) \/ Load(n + 1) > Capacity
  IN  /\ used' = Load(n)
      /\ queue' = SubSeq(q, n + 1, Len(q))
      /\ st' = [t \in Tasks |-> IF \E i \in 1..n : q[i] = t THEN "reserved" ELSE s[t]]

Admit(t, w, state) == /\ used' = used + w
                      /\ weight' = [weight EXCEPT ![t] = w]
                      /\ st' = [st EXCEPT ![t] = state]
                      /\ out' = [out EXCEPT ![t] = "admitted"]
                      /\ UNCHANGED queue

Refuse(t, reason) == /\ weight' = [weight EXCEPT ![t] = 0]
                     /\ st' = [st EXCEPT ![t] = "idle"]
                     /\ out' = [out EXCEPT ![t] = reason]
                     /\ UNCHANGED <<used, queue>>

\* The first look at the gate decides, unless the request has to wait.
Acquire(t, w) ==
  /\ st[t] = "idle"
  /\ CASE closed -> Refuse(t, "closed")
       [] ~closed /\ Fits(w) -> Admit(t, w, "fulfilled")
       [] ~closed /\ ~Fits(w) /\ ~HasRoom(w) -> Refuse(t, "full")
       [] OTHER -> /\ weight' = [weight EXCEPT ![t] = w]
                   /\ st' = [st EXCEPT ![t] = "joining"]
                   /\ out' = [out EXCEPT ![t] = "none"]
                   /\ UNCHANGED <<used, queue>>
  /\ UNCHANGED <<late, closed>>

\* A refused immediate request changes nothing.
TryAcquire(t, w) == /\ st[t] = "idle" /\ ~closed /\ Fits(w)
                    /\ Admit(t, w, "holding")
                    /\ UNCHANGED <<late, closed>>

\* End t's request or permit, return `returned` units and reconsider the line.
Leave(t, returned, state) ==
  /\ weight' = [weight EXCEPT ![t] = 0]
  /\ late' = [late EXCEPT ![t] = FALSE]
  /\ Select(used - returned, queue, [st EXCEPT ![t] = state])
  /\ UNCHANGED closed

\* A signal, the deadline of a scope or maxWait ends a pending request.
\* Interrupting an owner changes nothing, so it needs no action.
Interrupt(t) ==
  /\ \/ /\ st[t] \in {"joining", "waiting"}
        /\ weight' = [weight EXCEPT ![t] = 0]
        /\ late' = [late EXCEPT ![t] = FALSE]
        /\ LET s == [st EXCEPT ![t] = "idle"] IN
           IF Bug = "strandNext" THEN queue' = Without(queue, t) /\ st' = s /\ UNCHANGED used
           ELSE Select(used, Without(queue, t), s)
        /\ UNCHANGED closed
     \/ st[t] = "reserved" /\ Leave(t, IF Bug = "loseGrant" THEN 0 ELSE weight[t], "idle")
     \/ st[t] = "fulfilled" /\ Bug = "revokeOwner" /\ Leave(t, weight[t], "idle")
  /\ out' = [out EXCEPT ![t] = "interrupted"]

\* Everything can have changed since the first look, so the request looks again as it joins.
\* Its time can have run out as well.
Join(t) ==
  /\ st[t] = "joining"
  /\ LET w == weight[t]
         Enter == /\ queue' = Append(queue, t)
                  /\ st' = [st EXCEPT ![t] = "waiting"]
                  /\ UNCHANGED <<used, weight, out>>
     IN  IF late[t] /\ Bug # "joinLate" THEN Interrupt(t)
         ELSE /\ CASE Bug = "joinBlindly" -> Enter
                   [] Bug # "joinBlindly" /\ closed -> Refuse(t, "closed")
                   [] Bug # "joinBlindly" /\ ~closed /\ Fits(w) -> Admit(t, w, "fulfilled")
                   [] Bug # "joinBlindly" /\ ~closed /\ ~Fits(w) /\ ~HasRoom(w) -> Refuse(t, "full")
                   [] OTHER -> Enter
              /\ late' = [late EXCEPT ![t] = FALSE]
              /\ UNCHANGED closed

\* The time of a request runs out before its timer fires.
Expire(t) == /\ st[t] \in Pending /\ ~late[t]
             /\ late' = [late EXCEPT ![t] = TRUE]
             /\ UNCHANGED <<used, queue, st, weight, out, closed>>

\* The last check for an interruption. Ownership transfers unless the time has run out.
Fulfill(t) ==
  /\ st[t] = "reserved"
  /\ IF late[t] /\ Bug # "ignoreOverdue" THEN Interrupt(t)
     ELSE /\ st' = [st EXCEPT ![t] = "fulfilled"]
          /\ out' = [out EXCEPT ![t] = "admitted"]
          /\ late' = [late EXCEPT ![t] = FALSE]
          /\ UNCHANGED <<used, queue, weight, closed>>

Resume(t) == /\ st[t] = "fulfilled"
             /\ st' = [st EXCEPT ![t] = "holding"]
             /\ UNCHANGED <<used, queue, weight, late, out, closed>>

Release(t) == /\ st[t] = "holding" /\ Leave(t, weight[t], "released")
              /\ UNCHANGED out

\* The caller forgets its permit. Releasing it again before that returns nothing.
Forget(t) == /\ st[t] = "released"
             /\ Leave(t, IF Bug = "releaseTwice" /\ used > 0 THEN 1 ELSE 0, "idle")
             /\ UNCHANGED out

\* Refuses everyone who waits and reclaims reservations. Owners keep their permits.
\* A request whose time had run out before is interrupted instead. One that is joining finds out by itself.
Close ==
  LET Ended == {t \in Tasks : st[t] \in {"waiting", "reserved"}}
      Kept == IF Bug = "closeKeepsGrants" THEN {t \in Tasks : st[t] = "reserved"} ELSE {}
  IN  /\ ~closed
      /\ closed' = TRUE
      /\ queue' = <<>>
      /\ used' = used - Sum(weight, {t \in Ended \ Kept : st[t] = "reserved"})
      /\ st' = [t \in Tasks |-> IF t \in Ended \ Kept THEN "idle" ELSE st[t]]
      /\ weight' = [t \in Tasks |-> IF t \in Ended \ Kept THEN 0 ELSE weight[t]]
      /\ late' = [t \in Tasks |-> IF t \in Ended \ Kept THEN FALSE ELSE late[t]]
      /\ out' = [t \in Tasks |->
                  IF t \notin Ended \ Kept THEN out[t]
                  ELSE IF late[t] /\ Bug # "closeOverdue" THEN "interrupted" ELSE "closed"]

Next == \/ \E t \in Tasks : \/ \E w \in Weights : Acquire(t, w) \/ TryAcquire(t, w)
                            \/ Join(t) \/ Expire(t) \/ Interrupt(t)
                            \/ Fulfill(t) \/ Resume(t) \/ Release(t) \/ Forget(t)
        \/ Close

\* A call that joins runs to its end, the host keeps running microtasks and every owner eventually
\* releases. Nothing obliges anyone to request, a wait to be interrupted or the gate to close.
Fairness == \A t \in Tasks : /\ WF_vars(Join(t))
                             /\ WF_vars(Fulfill(t))
                             /\ WF_vars(Resume(t))
                             /\ WF_vars(Release(t))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

Available == Capacity - used

TypeOK == /\ used \in 0..Capacity /\ closed \in BOOLEAN
          /\ st \in [Tasks -> States] /\ weight \in [Tasks -> Weights \cup {0}]
          /\ late \in [Tasks -> BOOLEAN] /\ out \in [Tasks -> Outcomes]
          /\ Range(queue) = {t \in Tasks : st[t] = "waiting"}
          /\ Len(queue) = Cardinality(Range(queue))

\* The counter equals the reserved and owned weight, so nothing leaks or is returned twice.
Conserved == used = Sum(weight, {t \in Tasks : st[t] \in Owned \cup {"reserved"}})

\* The line stays within both limits.
Bounded == Len(queue) <= MaxCount /\ Sum(weight, Range(queue)) <= MaxWeight

\* Only a head too heavy for the available capacity can wait.
NoStrandedHead == queue = <<>> \/ weight[Head(queue)] > Available

\* Nobody waits for, or is about to receive, what a closed gate no longer gives.
ClosedIsFinal == closed => \A t \in Tasks : st[t] \notin {"waiting", "reserved"}

\* Capacity goes to a request only once everyone ahead of it has left the line.
ArrivalOrder ==
  [][\A i \in DOMAIN queue, t \in Tasks :
       /\ st[t] \in {"idle", "joining", "waiting"} /\ st'[t] \in Owned \cup {"reserved"}
       /\ \A j \in 1..i : queue[j] # t
       => st'[queue[i]] # "waiting"]_vars

\* Only its owner can end ownership.
OwnershipKept ==
  [][\A t \in Tasks : st[t] \in Owned /\ st'[t] \notin Owned => Release(t)]_vars

\* A request whose time ran out before the gate decided is interrupted, even if its timer is late.
InterruptionWins ==
  [][\A t \in Tasks : late[t] /\ ~late'[t] => out'[t] = "interrupted"]_vars

\* Expected to fail, which shows that requests are refused because too many wait.
NeverFull == \A t \in Tasks : out[t] # "full"

\* Liveness

\* Every request ends in ownership, a refusal or an interruption.
Served == \A t \in Tasks : (st[t] \in Pending) ~> (st[t] \notin Pending)
=============================================================================
