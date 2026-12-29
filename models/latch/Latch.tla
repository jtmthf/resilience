------------------------------- MODULE Latch -------------------------------
\* Countdown latch. It opens for good once it has received a fixed number of reports.
\* Opening and closing first look for waits whose deadline has passed. That runs abort listeners, which can
\* use the latch before the call continues, so each such step is one action and other calls interleave.
EXTENDS Naturals, FiniteSets

CONSTANTS
  Tasks,  \* Callers. Each has at most one wait at a time.
  Total,  \* Reports needed to open the latch.
  Bug     \* "none", or the rule to break. See the uses below.

VARIABLES
  count,     \* Reports still needed.
  accepted,  \* How many countDown() calls returned true.
  phase,     \* The latch's progress. See Phases.
  st,        \* Each task's progress through a wait.
  overdue    \* Waiting tasks whose deadline passed before the latch began to open or close, but whose timer is late.

vars == <<count, accepted, phase, st, overdue>>

\* counting -> opening -> open, or counting -> closing -> closed
Phases == {"counting", "opening", "open", "closing", "closed"}

\* idle -> waiting -> fulfilled, interrupted or rejected -> idle
Ended == {"fulfilled", "interrupted", "rejected"}
States == {"idle", "waiting"} \cup Ended

Waiting == {t \in Tasks : st[t] = "waiting"}

Init == /\ count = Total
        /\ accepted = 0
        /\ phase = IF Total = 0 THEN "open" ELSE "counting"
        /\ st = [t \in Tasks |-> "idle"]
        /\ overdue = {}

-----------------------------------------------------------------------------
Wait(t) == /\ st[t] = "idle"
           /\ st' = [st EXCEPT ![t] = CASE phase = "open" -> "fulfilled"
                                        [] phase = "closed" -> "rejected"
                                        [] OTHER -> "waiting"]
           /\ UNCHANGED <<count, accepted, phase, overdue>>

Resume(t) == /\ st[t] \in Ended
             /\ st' = [st EXCEPT ![t] = "idle"]
             /\ UNCHANGED <<count, accepted, phase, overdue>>

\* A deadline that passes while the latch opens or closes came too late to win.
\* If the implementation notices it anyway, that is an Interrupt.
Expire(t) == /\ phase = "counting" /\ t \in Waiting \ overdue
             /\ overdue' = overdue \cup {t}
             /\ UNCHANGED <<count, accepted, phase, st>>

\* Interrupting a wait that has ended changes nothing, so it needs no action.
Interrupt(t) ==
  /\ t \in Waiting
  /\ LET gone == IF Bug = "shareInterruption" THEN Waiting ELSE {t}
         counts == Bug = "countInterrupted" /\ phase = "counting"
     IN /\ st' = [u \in Tasks |-> IF u \in gone THEN "interrupted" ELSE st[u]]
        /\ overdue' = overdue \ gone
        /\ count' = IF counts THEN count - 1 ELSE count
        /\ phase' = IF counts /\ count = 1 THEN "opening" ELSE phase
  /\ UNCHANGED accepted

\* A countDown() that returns true. Any other call changes nothing, so it needs no action.
CountDown ==
  \/ /\ phase = "counting"
     /\ count' = count - 1
     /\ accepted' = accepted + 1
     /\ phase' = IF count = 1 THEN "opening" ELSE phase
     /\ UNCHANGED <<st, overdue>>
  \/ /\ phase = "closing" /\ count > 0 /\ Bug = "countWhileClosing"
     /\ count' = count - 1
     /\ accepted' = accepted + 1
     /\ UNCHANGED <<phase, st, overdue>>
  \/ /\ phase = "open" /\ accepted = Total /\ Bug = "acceptLate"
     /\ accepted' = accepted + 1
     /\ UNCHANGED <<count, phase, st, overdue>>

Close == /\ phase = "counting" \/ (phase = "open" /\ Bug = "closeOpen")
         /\ phase' = "closing"
         /\ UNCHANGED <<count, accepted, st, overdue>>

\* Once the overdue waits have gone, the latch ends all the others together.
Finish ==
  /\ phase \in {"opening", "closing"}
  /\ overdue = {} \/ Bug = "ignoreOverdue"
  /\ LET opens == phase = "opening"
         outcome == IF opens THEN "fulfilled" ELSE "rejected"
         all == [t \in Tasks |-> IF t \in Waiting THEN outcome ELSE st[t]]
     IN /\ phase' = IF opens THEN "open" ELSE "closed"
        /\ IF Bug = "wakeOne" /\ opens /\ Waiting # {}
           THEN \E t \in Waiting : st' = [st EXCEPT ![t] = outcome]
           ELSE st' = all
  /\ overdue' = {}
  /\ UNCHANGED <<count, accepted>>

\* What an opening or closing call does next.
Sweep == Finish \/ (phase # "counting" /\ \E t \in overdue : Interrupt(t))

Next == \/ \E t \in Tasks : Wait(t) \/ Resume(t) \/ Expire(t) \/ Interrupt(t)
        \/ CountDown \/ Close \/ Finish

\* The host keeps running microtasks and abort listeners return, so opening and closing finish.
\* Nothing obliges a caller to wait, report or close, or a wait to be interrupted.
Fairness == WF_vars(Sweep) /\ \A t \in Tasks : WF_vars(Resume(t))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

TypeOK == /\ count \in 0..Total
          /\ accepted \in 0..Total
          /\ phase \in Phases
          /\ st \in [Tasks -> States]
          /\ overdue \subseteq Waiting

\* Every report that returned true lowered the count by one, and nothing else did.
Conservation == accepted + count = Total

\* The latch opens when the last report arrives, and never otherwise.
OpensAtZero == phase \in {"opening", "open"} <=> count = 0

\* Once the count is zero, the latch stays open.
OpensPermanently == [][count = 0 => count' = 0 /\ phase' \in {"opening", "open"}]_vars

\* Nobody still waits at a latch that has opened or closed.
NoStrandedWaiter == phase \in {"open", "closed"} => Waiting = {}

\* Interrupting a wait leaves the count and every other wait alone.
Independence ==
  [][\A t \in Waiting : st'[t] = "interrupted" =>
       /\ UNCHANGED <<count, phase>>
       /\ \A u \in Tasks \ {t} : st'[u] = st[u]]_vars

\* An interruption that came before the latch began to open or close wins, even if its timer is late.
InterruptionWins == [][\A t \in overdue : st'[t] \in {"waiting", "interrupted"}]_vars

\* Liveness

\* Once the latch opens or closes, every wait ends.
Served == <>(phase # "counting") => \A t \in Tasks : (st[t] = "waiting") ~> (st[t] # "waiting")
=============================================================================
