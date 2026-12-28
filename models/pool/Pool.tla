---- MODULE Pool ----
EXTENDS Naturals, FiniteSets
CONSTANT Bug
Callers == {1, 2}
VARIABLES phase, owners, waiting, occupied
vars == <<phase, owners, waiting, occupied>>

Init == /\ phase = "empty" /\ occupied = 0
        /\ waiting = Callers /\ owners = {}
Start == /\ waiting # {} /\ phase = "empty"
         /\ phase' = "creating" /\ occupied' = occupied + 1
         /\ UNCHANGED <<waiting, owners>>
Lend == /\ phase \in {"creating", "idle"} /\ waiting # {}
        /\ ~(Bug = "strand" /\ phase = "idle")
        /\ \E c \in waiting : /\ waiting' = waiting \ {c}
                             /\ owners' = owners \cup {c}
        /\ phase' = "leased" /\ UNCHANGED occupied
Return == /\ phase = "leased" /\ owners' = {}
          /\ phase' \in {"idle", "destroying"}
          /\ occupied' = IF Bug = "free" /\ phase' = "destroying" THEN 0 ELSE occupied
          /\ UNCHANGED waiting
Finish == /\ phase = "destroying" /\ occupied' = occupied - 1
          /\ phase' = "empty" /\ UNCHANGED <<waiting, owners>>
\* A callback releases explicitly while its work is still running.
Early == /\ Bug = "early" /\ phase = "leased" /\ phase' = "idle"
         /\ UNCHANGED <<owners, waiting, occupied>>
Step == Start \/ Lend \/ Return \/ Finish
\* Finite arrivals, eventual return and successful lifecycle work under weak fairness.
Spec == Init /\ [][Step \/ Early]_vars /\ WF_vars(Step)
TypeOK == /\ phase \in {"empty", "creating", "idle", "leased", "destroying"}
          /\ owners \subseteq Callers /\ waiting \subseteq Callers /\ occupied \in 0..1
Accounting == /\ occupied = (IF phase = "empty" THEN 0 ELSE 1)
              /\ Cardinality(owners) = (IF phase = "leased" THEN 1 ELSE 0)
Exclusive == Cardinality(owners) <= 1
Drained == <>(waiting = {} /\ owners = {} /\ phase \in {"idle", "empty"})
====
