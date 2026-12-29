------------------------------ MODULE Group ------------------------------
CONSTANTS Children, Joiners, RegisterFirst, DropOnCancel, DropOnInterrupt
VARIABLES unused, live, tracked, closed, cancelled, waits
vars == <<unused, live, tracked, closed, cancelled, waits>>

Init == /\ unused = Children /\ live = {} /\ tracked = {}
        /\ closed = FALSE /\ cancelled = FALSE
        /\ waits = [j \in Joiners |-> "idle"]

\* Entry to user code. Any action, including Join, can reenter here.
Spawn(c) == /\ ~closed /\ c \in unused
            /\ unused' = unused \ {c} /\ live' = live \cup {c}
            /\ tracked' = IF RegisterFirst THEN tracked \cup {c} ELSE tracked
            /\ UNCHANGED <<closed, cancelled, waits>>

Finish(c) == /\ c \in live
             /\ live' = live \ {c} /\ tracked' = tracked \ {c}
             /\ UNCHANGED <<unused, closed, cancelled, waits>>

Cancel == /\ ~cancelled /\ closed' = TRUE /\ cancelled' = TRUE
          /\ tracked' = IF DropOnCancel THEN {} ELSE tracked
          /\ UNCHANGED <<unused, live, waits>>

Join(j) == /\ waits[j] = "idle" /\ closed' = TRUE
           /\ waits' = [waits EXCEPT ![j] = IF tracked = {} THEN "done" ELSE "waiting"]
           /\ UNCHANGED <<unused, live, tracked, cancelled>>

Interrupt(j) == /\ waits[j] = "waiting"
                /\ waits' = [waits EXCEPT ![j] = "interrupted"]
                /\ tracked' = IF DropOnInterrupt THEN {} ELSE tracked
                /\ UNCHANGED <<unused, live, closed, cancelled>>

Deliver(j) == /\ waits[j] = "waiting" /\ tracked = {}
              /\ waits' = [waits EXCEPT ![j] = "done"]
              /\ UNCHANGED <<unused, live, tracked, closed, cancelled>>

Next == Cancel \/ (\E c \in Children : Spawn(c) \/ Finish(c))
               \/ (\E j \in Joiners : Join(j) \/ Interrupt(j) \/ Deliver(j))

\* Only progress assumes eventual child completion and fair wakeups.
Spec == Init /\ [][Next]_vars
             /\ (\A c \in Children : WF_vars(Finish(c)))
             /\ (\A j \in Joiners : WF_vars(Deliver(j)))

TypeOK == /\ unused \subseteq Children /\ live \subseteq Children /\ tracked \subseteq Children
          /\ closed \in BOOLEAN /\ cancelled \in BOOLEAN
          /\ waits \in [Joiners -> {"idle", "waiting", "done", "interrupted"}]

Accounted == tracked = live
Quiescent == \A j \in Joiners : waits[j] = "done" => closed /\ live = {}
Progress == \A j \in Joiners : waits[j] = "waiting" ~> waits[j] \in {"done", "interrupted"}
============================================================================
