---- MODULE Pool ----
\* Each action is one synchronous turn. A caller waits in arrival order for any resource. Each
\* unfinished creation is assigned to at most one waiting caller, who receives its failure.
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS Callers, Slots, Bug
None == 0
VARIABLES phase, holder, caller, queue, live, closed, capacity
vars == <<phase, holder, caller, queue, live, closed, capacity>>

Phases == {"free", "creating", "signalled", "idle", "reserved", "leased", "destroying"}
Ended == {"returned", "interrupted", "failed", "closed"}

State == [phase |-> phase, holder |-> holder, caller |-> caller,
          queue |-> queue, live |-> live, closed |-> closed, capacity |-> capacity]
Become(s) == /\ phase' = s.phase /\ holder' = s.holder /\ caller' = s.caller
             /\ queue' = s.queue /\ live' = s.live /\ closed' = s.closed /\ capacity' = s.capacity

Last(q) == q[Len(q)]
In(s, p) == {x \in Slots : s.phase[x] = p}
Without(q, c) == SelectSeq(q, LAMBDA d : d # c)
Assigned(s, c) == {x \in In(s, "creating") : s.holder[x] = c}
Unassigned(s) == SelectSeq(s.queue, LAMBDA c : Assigned(s, c) = {})
Move(s, x, p, c) == [s EXCEPT !.phase[x] = p, !.holder[x] = c]

\* Gives each waiting caller in turn a spare creation or, if a slot is free, a new one.
RECURSIVE Supply(_)
Supply(s) ==
  LET spare == {x \in In(s, "creating") : s.holder[x] = None}
      free == In(s, "free")
  IN IF Unassigned(s) = <<>> THEN s
     ELSE LET c == IF Bug = "assign-last" THEN Last(Unassigned(s)) ELSE Head(Unassigned(s))
          IN IF spare # {} THEN Supply(Move(s, CHOOSE x \in spare : TRUE, "creating", c))
             ELSE IF free # {} /\ s.live < s.capacity
               THEN Supply([Move(s, CHOOSE x \in free : TRUE, "creating", c) EXCEPT !.live = @ + 1])
             ELSE s

Retained(s) == s.live - Cardinality(In(s, "destroying"))

\* After shrink, shift an outstanding creation to the oldest caller whose result is retired.
Displace(s) ==
  LET assigned == SelectSeq(s.queue, LAMBDA c : Assigned(s, c) # {})
  IN IF assigned = <<>> \/ Unassigned(s) = <<>> THEN s
     ELSE LET c == Head(Unassigned(s))
              d == Last(assigned)
          IN IF SelectSeq(s.queue, LAMBDA a : a \in {c, d}) = <<c, d>>
             THEN Move(s, CHOOSE y \in Assigned(s, d) : TRUE, "creating", c)
             ELSE s

\* Routes a resource that nobody owns to the oldest caller, idle storage or destruction.
Offer(s, x) ==
  IF s.closed THEN Move(s, x, "destroying", None)
  ELSE IF Retained(s) > s.capacity THEN Supply(Displace(Move(s, x, "destroying", None)))
  ELSE IF s.queue = <<>> THEN Move(s, x, "idle", None)
  ELSE LET c == IF Bug = "newest-first" THEN Last(s.queue) ELSE Head(s.queue)
           left == [s EXCEPT !.queue = Without(@, c), !.caller[c] = "reserved",
                             !.holder = [y \in Slots |-> IF y \in Assigned(s, c) THEN None ELSE @[y]]]
       IN Supply(Move(left, x, "reserved", c))

Init == /\ capacity = Cardinality(Slots)
        /\ phase = [x \in Slots |-> "free"] /\ holder = [x \in Slots |-> None]
        /\ caller = [c \in Callers |-> "away"] /\ queue = <<>> /\ live = 0 /\ closed = FALSE

Arrive(c) ==
  /\ caller[c] = "away"
  /\ IF closed THEN Become([State EXCEPT !.caller[c] = "closed"])
     ELSE IF In(State, "idle") # {}
       THEN \E x \in In(State, "idle") :
              Become(Move([State EXCEPT !.caller[c] = "owner"], x, "leased", c))
     ELSE Become(Supply([State EXCEPT !.caller[c] = "waiting", !.queue = Append(@, c)]))

Created(x) == phase[x] \in {"creating", "signalled"} /\ Become(Offer(Move(State, x, "creating", None), x))
Failed(x) ==
  /\ phase[x] \in {"creating", "signalled"}
  /\ LET c == holder[x]
         freed == [Move(State, x, "free", None) EXCEPT !.live = @ - 1]
     IN IF c = None THEN Become(IF Bug = "strand-slot" THEN freed ELSE Supply(freed))
        ELSE Become(Supply([freed EXCEPT !.caller[c] = "failed", !.queue = Without(@, c)]))

Interrupt(c) ==
  LET left == [State EXCEPT !.caller[c] = "interrupted", !.queue = Without(@, c)]
  IN \/ /\ caller[c] = "waiting"
        /\ Become([left EXCEPT
             !.phase = [x \in Slots |-> IF x \notin Assigned(State, c) THEN @[x]
                                        ELSE IF Bug = "forget-creation" THEN "free" ELSE "signalled"],
             !.holder = [x \in Slots |-> IF x \in Assigned(State, c) THEN None ELSE @[x]]])
     \/ /\ caller[c] = "reserved"
        /\ \E x \in In(State, "reserved") :
             /\ holder[x] = c
             /\ Become(IF Bug = "strand-grant" THEN Move(left, x, "idle", None) ELSE Offer(left, x))

\* An owner's interruption takes the resource from it.
Revoke(x) == Bug = "revoke-owner" /\ phase[x] = "leased"
             /\ Become(Offer([State EXCEPT !.caller[holder[x]] = "interrupted"], x))

Fulfill(x) == /\ phase[x] = "reserved"
              /\ Become(Move([State EXCEPT !.caller[holder[x]] = "owner"], x, "leased", holder[x]))
Return(x) ==
  /\ phase[x] = "leased"
  /\ LET left == [State EXCEPT !.caller[holder[x]] = "returned"]
     IN \/ Become(Offer(left, x))
        \/ Become(Move(left, x, IF Bug = "free" THEN "free" ELSE "destroying", None))
Destroyed(x) == /\ phase[x] = "destroying"
                /\ Become(Supply([Move(State, x, "free", None) EXCEPT !.live = @ - 1]))

Close ==
  /\ ~closed
  /\ Become([State EXCEPT
       !.closed = TRUE, !.queue = <<>>,
       !.caller = [c \in Callers |-> IF @[c] \in {"waiting", "reserved"} THEN "closed" ELSE @[c]],
       !.phase = [x \in Slots |-> CASE @[x] \in {"idle", "reserved"} -> "destroying"
                                    [] @[x] = "creating" -> "signalled"
                                    [] OTHER -> @[x]],
       !.holder = [x \in Slots |-> IF phase[x] = "leased" THEN @[x] ELSE None]])

\* A callback releases explicitly while its work is still running.
Early(x) == Bug = "early" /\ phase[x] = "leased" /\ Become(Offer(State, x))

Next == \/ \E c \in Callers : Arrive(c) \/ Interrupt(c)
        \/ \E x \in Slots : Created(x) \/ Failed(x) \/ Fulfill(x) \/ Return(x) \/ Destroyed(x) \/ Early(x) \/ Revoke(x)
        \/ Close
\* Lifecycle work settles, owners return and reservations are fulfilled. Nobody has to interrupt or close.
Fairness == /\ \A c \in Callers : WF_vars(Arrive(c))
            /\ \A x \in Slots : /\ WF_vars(Created(x) \/ Failed(x)) /\ WF_vars(Fulfill(x))
                                /\ WF_vars(Return(x)) /\ WF_vars(Destroyed(x))
Spec == Init /\ [][Next]_vars /\ Fairness

RECURSIVE Trim(_)
Trim(s) ==
  IF Retained(s) > s.capacity /\ In(s, "idle") # {}
  THEN Trim(Move(s, CHOOSE x \in In(s, "idle") : TRUE, "destroying", None))
  ELSE s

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
          /\ closed \in BOOLEAN
\* Every resource that exists, or that a callback might still create or destroy, occupies one slot.
Accounting == live = Cardinality({x \in Slots : phase[x] # "free"})
\* Owners and reserved callers have exactly one resource each, and nobody shares one.
Exclusive == \A c \in Callers :
  /\ Cardinality({x \in In(State, "leased") : holder[x] = c}) = (IF caller[c] = "owner" THEN 1 ELSE 0)
  /\ Cardinality({x \in In(State, "reserved") : holder[x] = c}) = (IF caller[c] = "reserved" THEN 1 ELSE 0)
\* Nobody waits beside an idle resource, a free slot or a creation that no one else expects.
NoStrandedCaller ==
  /\ queue # <<>> => In(State, "idle") = {}
  /\ Unassigned(State) # <<>> =>
       live >= capacity /\ \A x \in In(State, "creating") : holder[x] # None
\* Callers with a creation are always ahead of those without, so two queues can hold them.
AssignedFirst == \A i, j \in 1..Len(queue) :
  i < j /\ Assigned(State, queue[j]) # {} => Assigned(State, queue[i]) # {}
ArrivalOrder == [][\A c \in Callers :
  caller[c] = "waiting" /\ caller'[c] = "reserved" => Head(queue) = c]_vars
OwnershipKept == [][\A c \in Callers : caller[c] = "owner" => caller'[c] \in {"owner", "returned"}]_vars
Served == <>[](\A c \in Callers : caller[c] \in Ended)
Quiescent == <>[](\A x \in Slots : phase[x] \in {"free", "idle"})
====
