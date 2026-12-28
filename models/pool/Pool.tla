---- MODULE Pool ----
EXTENDS Naturals, FiniteSets
CONSTANT EarlyReturn
Callers == {1, 2}
VARIABLES phase, owners, waiting, occupied
vars == <<phase, owners, waiting, occupied>>

Init == /\ phase = "empty" /\ occupied = 0
        /\ waiting = Callers /\ owners = {}
Start == /\ waiting # {} /\ phase = "empty"
         /\ phase' = "creating" /\ occupied' = occupied + 1
         /\ UNCHANGED <<waiting, owners>>
Ready == /\ phase = "creating" /\ phase' = "idle"
         /\ UNCHANGED <<waiting, owners, occupied>>
Lend == /\ phase = "idle" /\ waiting # {}
        /\ \E c \in waiting : /\ waiting' = waiting \ {c}
                             /\ owners' = owners \cup {c}
        /\ phase' = "leased" /\ UNCHANGED occupied
Return == /\ phase = "leased" /\ owners' = {}
          /\ phase' \in {"idle", "destroying"}
          /\ UNCHANGED <<waiting, occupied>>
Finish == /\ phase = "destroying" /\ occupied' = occupied - 1
          /\ phase' = "empty" /\ UNCHANGED <<waiting, owners>>
\* A callback releases explicitly while its work is still running.
Early == /\ EarlyReturn /\ phase = "leased" /\ phase' = "idle"
         /\ UNCHANGED <<owners, waiting, occupied>>
Step == Start \/ Ready \/ Lend \/ Return \/ Finish
Spec == Init /\ [][Step \/ Early]_vars /\ WF_vars(Step)
Accounting == /\ occupied = (IF phase = "empty" THEN 0 ELSE 1)
              /\ Cardinality(owners) = (IF phase = "leased" THEN 1 ELSE 0)
Exclusive == Cardinality(owners) <= 1
Drained == <>(waiting = {} /\ owners = {} /\ phase \in {"idle", "empty"})
====
