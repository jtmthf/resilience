---- MODULE Pool ----
\* Each action is one synchronous turn. A caller waits in arrival order for any resource. Each
\* unfinished creation is assigned to at most one waiting caller, who receives its failure. If the pool
\* validates, so is each candidate being checked, and a caller whose candidate is unhealthy waits on.
\* Nobody relies on work whose caller was interrupted: a "signalled" creation or an "abandoned" check.
EXTENDS Naturals, Sequences, FiniteSets, TLC
CONSTANTS Callers, Slots, Validates, Bug
None == 0
\* The slots in trusted hold a resource that is new or passed its check, and has not been idle or lent since.
\* The slots in failed are those whose last destruction failed and has not been confirmed.
VARIABLES phase, holder, caller, queue, live, closed, trusted, failed, capacity, overdue, supplyPending, overdueCreationCapture
vars == <<phase, holder, caller, queue, live, closed, trusted, failed, capacity, overdue, supplyPending, overdueCreationCapture>>

Phases == {"free", "creating", "signalled", "validating", "abandoned", "idle", "reserved", "leased", "destroying", "quarantined"}
Ended == {"returned", "interrupted", "failed", "closed"}

State == [phase |-> phase, holder |-> holder, caller |-> caller,
          queue |-> queue, live |-> live, closed |-> closed, trusted |-> trusted,
          failed |-> failed, capacity |-> capacity, overdue |-> overdue, supplyPending |-> supplyPending,
          overdueCreationCapture |-> overdueCreationCapture]
Become(s) == /\ phase' = s.phase /\ holder' = s.holder /\ caller' = s.caller
             /\ queue' = s.queue /\ live' = s.live /\ closed' = s.closed
             /\ trusted' = s.trusted /\ failed' = s.failed /\ capacity' = s.capacity /\ overdue' = s.overdue
             /\ supplyPending' = s.supplyPending
             /\ overdueCreationCapture' = s.overdueCreationCapture

Last(q) == q[Len(q)]
In(s, p) == {x \in Slots : s.phase[x] = p}
Without(q, c) == SelectSeq(q, LAMBDA d : d # c)
Supplies(s) == In(s, "creating") \cup In(s, "validating")
Assigned(s, c) == {x \in Supplies(s) : s.holder[x] = c}
Unassigned(s) == SelectSeq(s.queue, LAMBDA c : Assigned(s, c) = {})
Move(s, x, p, c) == [s EXCEPT !.phase[x] = p, !.holder[x] = c]
Assign(s, x, p, c) ==
  IF p = "creating" /\ c \in s.overdue
  THEN [Move(s, x, p, c) EXCEPT !.overdueCreationCapture = TRUE]
  ELSE Move(s, x, p, c)

\* Only a pool that validates needs to know, so the state space of any other stays the same.
Trust(s, x) == IF Validates THEN [s EXCEPT !.trusted = @ \cup {x}] ELSE s
Distrust(s, x) == [s EXCEPT !.trusted = @ \ {x}]

Skip(s, c) == [s EXCEPT !.caller[c] = "interrupted", !.queue = Without(@, c)]

\* Gives each waiting caller in turn a spare check, a check of an idle resource, a spare creation or,
\* if a slot is free, a new one. Without validation, nobody waits beside an idle resource. A late
\* deadline is noticed before any assignment. The broken variant misses that check only for spares.
RECURSIVE Supply(_)
Supply(s) ==
  LET Spare(p) == {x \in In(s, p) : s.holder[x] = None}
      free == In(s, "free")
  IN IF Unassigned(s) = <<>> THEN s
     ELSE LET c == IF Bug = "assign-last" THEN Last(Unassigned(s)) ELSE Head(Unassigned(s))
              Give(xs, p) == Assign(s, CHOOSE x \in xs : TRUE, p, c)
              SkipOrGive(xs, p) == IF c \in s.overdue /\ Bug # "spare-overdue"
                                   THEN Skip(s, c) ELSE Give(xs, p)
          IN IF Spare("validating") # {} THEN Supply(SkipOrGive(Spare("validating"), "validating"))
             ELSE IF In(s, "idle") # {} THEN Supply(SkipOrGive(In(s, "idle"), "validating"))
             ELSE IF Spare("creating") # {} THEN Supply(SkipOrGive(Spare("creating"), "creating"))
             ELSE IF free # {} /\ s.live < s.capacity
               THEN IF c \in s.overdue THEN Supply(Skip(s, c))
                    ELSE Supply([Give(free, "creating") EXCEPT !.live = @ + 1])
             ELSE s

Retained(s) == s.live - Cardinality(In(s, "destroying"))
Excess(s) == Retained(s) > s.capacity

\* Routes a trusted resource that nobody owns to the oldest caller, idle storage or destruction.
Offer(s, x) ==
  IF s.closed \/ Excess(s) THEN Distrust(Move(s, x, "destroying", None), x)
  ELSE IF s.queue = <<>> THEN Distrust(Move(s, x, "idle", None), x)
  ELSE LET c == IF Bug = "newest-first" THEN Last(s.queue) ELSE Head(s.queue)
           left == [s EXCEPT !.queue = Without(@, c), !.caller[c] = "reserved",
                             !.holder = [y \in Slots |-> IF y \in Assigned(s, c) THEN None ELSE @[y]]]
       IN [Move(left, x, "reserved", c) EXCEPT !.supplyPending = @ \/ Assigned(s, c) # {}]

\* Routes a resource back from its owner. It must pass a check before anyone waiting can have it.
Recycle(s, x) ==
  IF Validates /\ ~s.closed /\ ~Excess(s) /\ s.queue # <<>>
  THEN [Move(s, x, "validating", None) EXCEPT !.supplyPending = TRUE]
  ELSE Offer(s, x)

\* The caller expecting x takes over whatever the other caller, if any, was expecting.
TakeOver(s, x, other) ==
  LET c == s.holder[x]
      given == IF c = None \/ other = None \/ other = c THEN {} ELSE Assigned(s, other)
  IN [s EXCEPT !.holder = [y \in Slots |-> IF y \in given THEN c ELSE IF y = x THEN None ELSE @[y]],
               !.overdueCreationCapture = @ \/
                 (c \in s.overdue /\ \E y \in given : s.phase[y] = "creating")]

CatchUpSettled(s, x) ==
  LET c == s.holder[x]
  IN IF c # None /\ c \in s.overdue /\ Bug # "takeover-overdue"
     THEN [Skip(s, c) EXCEPT !.holder[x] = None]
     ELSE s

\* The caller expecting x cannot have it, because it is unhealthy or exceeds a reduced capacity. The newest
\* caller with a supply gives it up, so that callers with one stay ahead of those without.
Discard(s, x) ==
  LET caughtUp == CatchUpSettled(s, x)
      supplied == SelectSeq(caughtUp.queue, LAMBDA c : Assigned(caughtUp, c) # {})
      newest == IF supplied = <<>> \/ Bug = "keep-order" THEN None ELSE Last(supplied)
      left == Distrust(Move(TakeOver(caughtUp, x, newest), x, "destroying", None), x)
  IN IF Bug = "strand-unhealthy" THEN left ELSE Supply(left)

\* A new or healthy resource goes to the oldest caller, so the one expecting it needs another supply.
Ready(s, x) ==
  LET caughtUp == CatchUpSettled(s, x)
      other == IF caughtUp.queue = <<>> THEN None ELSE Head(caughtUp.queue)
  IN IF ~caughtUp.closed /\ Excess(caughtUp)
     THEN Discard(caughtUp, x)
     ELSE Offer(Trust(TakeOver(caughtUp, x, other), x), x)

Init == /\ capacity = Cardinality(Slots)
        /\ phase = [x \in Slots |-> "free"] /\ holder = [x \in Slots |-> None]
        /\ caller = [c \in Callers |-> "away"] /\ queue = <<>> /\ live = 0 /\ closed = FALSE
        /\ trusted = {} /\ failed = {} /\ overdue = {} /\ supplyPending = FALSE /\ overdueCreationCapture = FALSE

Arrive(c) ==
  /\ caller[c] = "away"
  /\ IF closed THEN Become([State EXCEPT !.caller[c] = "closed"])
     ELSE IF ~Validates /\ In(State, "idle") # {}
       THEN \E x \in In(State, "idle") :
              Become(Move([State EXCEPT !.caller[c] = "owner"], x, "leased", c))
     ELSE Become(Supply([State EXCEPT !.caller[c] = "waiting", !.queue = Append(@, c)]))

Created(x) == phase[x] \in {"creating", "signalled"} /\ Become(Ready(State, x))
Failed(x) ==
  /\ phase[x] \in {"creating", "signalled"}
  /\ LET c == holder[x]
         freed == [Move(State, x, "free", None) EXCEPT !.live = @ - 1]
         outcome == IF c \in overdue THEN "interrupted" ELSE "failed"
     IN IF c = None THEN Become(IF Bug = "strand-slot" THEN freed ELSE Supply(freed))
        ELSE Become(Supply([freed EXCEPT !.caller[c] = outcome, !.queue = Without(@, c)]))

Healthy(x) == phase[x] \in {"validating", "abandoned"} /\ Become(Ready(State, x))
Unhealthy(x) == phase[x] \in {"validating", "abandoned"} /\ Become(Discard(State, x))

PassDeadline(c) ==
  /\ caller[c] \in {"waiting", "reserved"} /\ c \notin overdue
  /\ Become([State EXCEPT !.overdue = @ \cup {c}])

Interrupt(c) ==
  LET left == Skip(State, c)
  IN \/ /\ caller[c] = "waiting"
        /\ LET checked == Assigned(State, c) \cap In(State, "validating")
               gone == [left EXCEPT
                 !.phase = [x \in Slots |-> IF x \notin Assigned(State, c) THEN @[x]
                                            ELSE IF x \in checked THEN "abandoned"
                                            ELSE IF Bug = "forget-creation" THEN "free" ELSE "signalled"],
                 !.holder = [x \in Slots |-> IF x \in Assigned(State, c) THEN None ELSE @[x]]]
           IN Become(IF Bug = "lend-candidate" /\ checked # {}
                     THEN Offer(gone, CHOOSE x \in checked : TRUE) ELSE gone)
     \/ /\ caller[c] = "reserved"
        /\ \E x \in In(State, "reserved") :
             /\ holder[x] = c
             /\ Become(IF Bug = "strand-grant" THEN Move(left, x, "idle", None) ELSE Offer(left, x))

Notice(c) == c \in overdue /\ caller[c] \in {"waiting", "reserved"} /\ Interrupt(c)

\* An owner's interruption takes the resource from it.
Revoke(x) == Bug = "revoke-owner" /\ phase[x] = "leased"
             /\ Become(Offer([State EXCEPT !.caller[holder[x]] = "interrupted"], x))

Fulfill(x) == /\ phase[x] = "reserved"
              /\ IF holder[x] \in overdue THEN Become(Offer(Skip(State, holder[x]), x))
                 ELSE Become(Move([State EXCEPT !.caller[holder[x]] = "owner"], x, "leased", holder[x]))
Return(x) ==
  /\ phase[x] = "leased"
  /\ LET left == Distrust([State EXCEPT !.caller[holder[x]] = "returned"], x)
     IN \/ Become(Recycle(left, x))
        \/ Become(Move(left, x, IF Bug = "free" THEN "free" ELSE "destroying", None))
Destroyed(x) == /\ phase[x] = "destroying"
                /\ Become(Supply([Move(State, x, "free", None) EXCEPT !.live = @ - 1]))

RECURSIVE Trim(_)
Trim(s) ==
  IF Retained(s) > s.capacity /\ In(s, "idle") # {}
  THEN Trim(Move(s, CHOOSE x \in In(s, "idle") : TRUE, "destroying", None))
  ELSE s

\* A failed destruction quarantines its slot while open, so neither lending nor a new creation can
\* use it until an explicit reconcile. Once closed, quarantine has ended and the failed slot is
\* dropped from the pool's accounting without touching the resource.
DestroyFailed(x) ==
  /\ phase[x] = "destroying"
  /\ IF closed
       THEN Become(Supply([Move(State, x, "free", None) EXCEPT !.live = @ - 1]))
       ELSE IF Bug = "replace-quarantined"
              THEN Become(Supply([Distrust(Move(State, x, "free", None), x) EXCEPT
                   !.live = @ - 1, !.failed = @ \cup {x}]))
            ELSE IF Bug = "retry-destruction"
                   THEN Become([Distrust(Move(State, x, "destroying", None), x) EXCEPT
                        !.failed = failed \cup {x}])
                   ELSE Become(Trim([Distrust(Move(State, x, "quarantined", None), x) EXCEPT
                        !.failed = failed \cup {x}]))

\* Explicit confirmation of independent destruction restores one quarantined slot, exactly once.
\* It neither runs destruction again nor touches the resource.
Reconcile(x) ==
  /\ ~closed
  /\ \/ phase[x] = "quarantined"
     \/ Bug = "reconcile-twice" /\ phase[x] = "free"
  /\ IF Bug = "reconcile-unrelated"
       THEN Become(Supply([Move(State, x, "idle", None) EXCEPT
            !.failed = @ \ {x}]))
       ELSE Become(Supply([Move(State, x, "free", None) EXCEPT
            !.live = @ - 1, !.failed = @ \ {x}]))

Close ==
  /\ ~closed
  /\ Become([State EXCEPT
       !.closed = TRUE, !.queue = <<>>,
       !.failed = IF Bug = "close-keeps-quarantine" THEN failed ELSE {},
       !.caller = [c \in Callers |-> IF @[c] \notin {"waiting", "reserved"} THEN @[c]
                                      ELSE IF c \in overdue THEN "interrupted" ELSE "closed"],
       !.phase = [x \in Slots |-> CASE @[x] \in {"idle", "reserved"} -> "destroying"
                                    [] @[x] = "creating" -> "signalled"
                                    [] @[x] = "quarantined" /\ Bug # "close-keeps-quarantine" -> "free"
                                    [] OTHER -> @[x]],
       !.live = live - Cardinality(In(State, "quarantined")),
       !.trusted = @ \ In(State, "reserved"),
       !.holder = [x \in Slots |-> IF phase[x] = "leased" THEN @[x] ELSE None]])

\* A callback releases explicitly while its work is still running.
Early(x) == Bug = "early" /\ phase[x] = "leased" /\ Become(Offer(State, x))

PumpSupply == /\ supplyPending /\ Become(Supply([State EXCEPT !.supplyPending = FALSE]))

Next == \/ PumpSupply
        \/ \E c \in Callers : Arrive(c) \/ PassDeadline(c) \/ Interrupt(c)
        \/ \E x \in Slots : \/ Created(x) \/ Failed(x) \/ Healthy(x) \/ Unhealthy(x) \/ Fulfill(x)
                            \/ Return(x) \/ Destroyed(x) \/ DestroyFailed(x) \/ Reconcile(x)
                            \/ Early(x) \/ Revoke(x)
        \/ Close
\* Lifecycle work settles, owners return, quarantined slots are reconciled, reservations are fulfilled and
\* pending supply runs. Deadlines need not pass, but once one has, its timer eventually notices. Nobody else
\* has to interrupt or close.
Fairness == /\ \A c \in Callers : WF_vars(Arrive(c)) /\ WF_vars(Notice(c))
            /\ WF_vars(PumpSupply)
            /\ \A x \in Slots : /\ WF_vars(Created(x) \/ Failed(x)) /\ WF_vars(Healthy(x) \/ Unhealthy(x))
                                /\ WF_vars(Fulfill(x))
                                /\ WF_vars(Return(x)) /\ WF_vars(Destroyed(x) \/ DestroyFailed(x))
                                /\ WF_vars(Reconcile(x))
Spec == Init /\ [][Next]_vars /\ Fairness

Resize == /\ ~closed
          /\ \E n \in 0..Cardinality(Slots) : Become(Supply(Trim([State EXCEPT !.capacity = n])))
Warm == /\ ~closed /\ live < capacity
        /\ \E x \in In(State, "free") :
             Become([Move(State, x, "creating", None) EXCEPT !.live = @ + 1])
Expire == \E x \in In(State, "idle") : Become(Move(State, x, "destroying", None))
SizingSpec == Init /\ [][Next \/ Resize \/ Warm \/ Expire]_vars
NoIdleExcess == Retained(State) > capacity => In(State, "idle") = {}
CreationBound == [][live' > live => live' <= capacity']_vars

TypeOK == /\ capacity \in 0..Cardinality(Slots)
          /\ phase \in [Slots -> Phases] /\ holder \in [Slots -> Callers \cup {None}]
          /\ caller \in [Callers -> {"away", "waiting", "reserved", "owner"} \cup Ended]
          /\ \A c \in Callers : caller[c] = "waiting" <=> \E i \in 1..Len(queue) : queue[i] = c
          /\ closed \in BOOLEAN /\ trusted \subseteq Slots /\ failed \subseteq Slots /\ overdue \subseteq Callers
          /\ supplyPending \in BOOLEAN /\ overdueCreationCapture \in BOOLEAN
\* Every slot that failed destruction and was not reconciled stays quarantined while the pool is open:
\* it is never lent, retired as idle or reused for a new creation before confirmation.
FailedNotLent == \A x \in failed : ~closed => phase[x] = "quarantined"
\* Once closed, quarantine has ended.
ClosedNotQuarantined == closed => In(State, "quarantined") = {} /\ failed = {}
\* A quarantined slot leaves quarantine only by closing or by confirmation that frees its slot.
QuarantineKept == [][\A x \in Slots :
  phase[x] = "quarantined" /\ phase'[x] # "quarantined" =>
    closed' \/ (phase'[x] \in {"free", "creating"} /\ x \notin failed' /\ x \notin trusted')]_vars
\* Every resource that exists, or that a callback might still create, check or destroy, occupies one slot.
Accounting == live = Cardinality({x \in Slots : phase[x] # "free"})
\* Owners and reserved callers have exactly one resource each, and nobody shares one.
Exclusive == \A c \in Callers :
  /\ Cardinality({x \in In(State, "leased") : holder[x] = c}) = (IF caller[c] = "owner" THEN 1 ELSE 0)
  /\ Cardinality({x \in In(State, "reserved") : holder[x] = c}) = (IF caller[c] = "reserved" THEN 1 ELSE 0)
\* Nobody waits beside a free slot or a supply that no one else expects, or beside an idle resource
\* unless another one is being checked for them.
NoStrandedCaller ==
  /\ In(State, "idle") # {} =>
       \A i \in 1..Len(queue) : Assigned(State, queue[i]) \cap In(State, "validating") # {}
  /\ Unassigned(State) # <<>> /\ ~supplyPending =>
       live >= capacity /\ \A x \in Supplies(State) : holder[x] # None
\* No caller gets a recycled resource that has yet to pass its check.
OnlyTrusted == Validates => In(State, "reserved") \cup In(State, "leased") \subseteq trusted
\* Callers with a supply are always ahead of those without, so two queues can hold them.
AssignedFirst == \A i, j \in 1..Len(queue) :
  i < j /\ Assigned(State, queue[j]) # {} => Assigned(State, queue[i]) # {}
\* A monotonic record of creation assigned or transferred to an already-overdue caller. Expiry after a
\* legal assignment is allowed, but a later assignment is not.
NoOverdueCreation == ~overdueCreationCapture
\* A caller is served only once everyone who arrived earlier has stopped waiting.
ArrivalOrder == [][\A c \in Callers :
  caller[c] = "waiting" /\ caller'[c] = "reserved" =>
    \A i \in 1..Len(queue) : queue[i] = c =>
      \A j \in 1..(i - 1) : caller'[queue[j]] # "waiting"]_vars
OwnershipKept == [][\A c \in Callers : caller[c] = "owner" => caller'[c] \in {"owner", "returned"}]_vars
\* Renaming callers or slots changes nothing. The large configurations check safety once per group of equivalent
\* states. TLC cannot check progress this way.
Symmetry == Permutations(Callers) \cup Permutations(Slots)
Served == <>[](\A c \in Callers : caller[c] \in Ended)
Quiescent == <>[](\A x \in Slots : phase[x] \in {"free", "idle"})
====
