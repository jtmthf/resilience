------------------------------ MODULE Barrier ------------------------------
\* Reusable barrier. Each round releases a fixed number of participants together, or breaks for them all.
\* Completing, resetting and closing first look for interruptions that the barrier has yet to notice. That
\* runs abort listeners, which can use the barrier before the call continues, so each step of such a call is
\* one action and other calls interleave.
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Tasks,   \* Callers. Each has at most one arrival at a time.
  Size,    \* Participants needed to complete a round.
  Rounds,  \* Rounds that accept arrivals. Nobody arrives after the last.
  Nested,  \* Most calls in progress at once, because listeners run during one of them.
  Bug      \* "none", or the rule to break. See the uses below.

VARIABLES
  round,    \* The current round.
  status,   \* The outcome of each round. See Statuses.
  cause,    \* What broke each round: a task's interruption or a reset.
  closed,   \* Whether the barrier has closed.
  calls,    \* Calls in progress, as <<kind, round>>.
  st,       \* Each task's progress through an arrival.
  at,       \* The round that each task arrived for, or 0.
  overdue   \* Waiting tasks whose interruption came before any call in progress, but has yet to be noticed.

vars == <<round, status, cause, closed, calls, st, at, overdue>>

All == 1..(Rounds + 1)
Statuses == {"open", "completed", "broken", "closed"}
Kinds == {"complete", "reset", "close"}

\* idle -> waiting -> released, interrupted, broken or closed -> idle
\* idle -> failing -> interrupted, if the interruption is noticed on arrival
Ended == {"released", "interrupted", "broken", "closed"}
States == {"idle", "waiting", "failing"} \cup Ended

Waiting(r) == {t \in Tasks : st[t] = "waiting" /\ at[t] = r}
Unnoticed(r) == overdue \cap Waiting(r)

Init == /\ round = 1
        /\ status = [r \in All |-> "open"]
        /\ cause = [r \in All |-> "none"]
        /\ closed = FALSE
        /\ calls = {}
        /\ st = [t \in Tasks |-> "idle"]
        /\ at = [t \in Tasks |-> 0]
        /\ overdue = {}

-----------------------------------------------------------------------------
\* A full round takes another arrival only from the listener of an interruption that is about to break it.
Join(t) ==
  /\ status[round] = "open" /\ ~closed
  /\ \/ Cardinality(Waiting(round)) < Size
     \/ Unnoticed(round) # {}
     \/ Bug = "overfill"
  /\ st' = [st EXCEPT ![t] = "waiting"]
  /\ at' = [at EXCEPT ![t] = round]
  /\ calls' = IF Cardinality(Waiting(round)) + 1 >= Size
              THEN calls \cup {<<"complete", round>>} ELSE calls
  /\ UNCHANGED <<round, status>>

Refuse(t) ==
  \/ /\ closed
     /\ st' = [st EXCEPT ![t] = "closed"]
     /\ UNCHANGED <<round, status, calls, at>>
  \/ /\ ~closed /\ status[round] = "broken"
     /\ st' = [st EXCEPT ![t] = IF Bug = "joinBroken" THEN "waiting" ELSE "broken"]
     /\ at' = [at EXCEPT ![t] = round]
     /\ UNCHANGED <<round, status, calls>>

Arrive(t) == /\ st[t] = "idle" /\ round <= Rounds
             /\ Join(t) \/ Refuse(t)
             /\ UNCHANGED <<cause, closed, overdue>>

\* The arrival notices that it is already interrupted. That can run listeners before it fails.
ArriveInterrupted(t) ==
  /\ st[t] = "idle" /\ round <= Rounds
  /\ st' = [st EXCEPT ![t] = "failing"]
  /\ at' = [at EXCEPT ![t] = round]
  /\ UNCHANGED <<round, status, cause, closed, calls, overdue>>

Break(r, why) == /\ status' = [status EXCEPT ![r] = "broken"]
                 /\ cause' = [cause EXCEPT ![r] = why]

\* An arrival that fails breaks the round that it was meant for, unless that round is over.
FailArrival(t) ==
  /\ st[t] = "failing"
  /\ st' = [st EXCEPT ![t] = "interrupted"]
  /\ LET r == IF Bug = "breakSuccessor" THEN round ELSE at[t]
     IN IF status[r] = "open"
        THEN Break(r, t) /\ UNCHANGED at
        ELSE at' = [at EXCEPT ![t] = 0] /\ UNCHANGED <<status, cause>>
  /\ UNCHANGED <<round, closed, calls, overdue>>

Resume(t) == /\ st[t] \in Ended
             /\ st' = [st EXCEPT ![t] = "idle"]
             /\ at' = [at EXCEPT ![t] = 0]
             /\ UNCHANGED <<round, status, cause, closed, calls, overdue>>

\* A signal aborts or a deadline passes, but the barrier has yet to be told. One that comes while a call is
\* in progress is too late to win. If the implementation notices it anyway, that is an Interrupt.
Expire(t) == /\ calls = {} /\ st[t] = "waiting" /\ t \notin overdue
             /\ overdue' = overdue \cup {t}
             /\ UNCHANGED <<round, status, cause, closed, calls, st, at>>

\* The barrier notices an interruption, which breaks the round if it is still open.
Interrupt(t) ==
  /\ st[t] = "waiting"
  /\ st' = [st EXCEPT ![t] = "interrupted"]
  /\ overdue' = overdue \ {t}
  /\ IF \/ status[at[t]] = "open" /\ Bug # "leaveQuietly"
        \/ status[at[t]] = "broken" /\ Bug = "replaceCause"
     THEN Break(at[t], t)
     ELSE UNCHANGED <<status, cause>>
  /\ UNCHANGED <<round, closed, calls, at>>

\* A source that aborts after the wait ended changes nothing, so only the broken rule needs an action.
LateNotification(t) ==
  /\ Bug = "lateNotification"
  /\ st[t] = "released" /\ status[round] = "open" /\ Waiting(round) # {}
  /\ Break(round, t)
  /\ UNCHANGED <<round, closed, calls, st, at, overdue>>

Reset ==
  /\ ~closed /\ Cardinality(calls) < Nested
  /\ \/ /\ status[round] = "broken"
        /\ round' = round + 1
        /\ UNCHANGED calls
     \/ /\ status[round] = "open" /\ Waiting(round) # {}
        /\ IF Bug = "abandon"
           THEN round' = round + 1 /\ UNCHANGED calls
           ELSE calls' = calls \cup {<<"reset", round>>} /\ UNCHANGED round
  /\ UNCHANGED <<status, cause, closed, st, at, overdue>>

Close == /\ ~closed /\ Cardinality(calls) < Nested
         /\ calls' = calls \cup {<<"close", round>>}
         /\ UNCHANGED <<round, status, cause, closed, st, at, overdue>>

\* The last arrival releases everyone and opens the next round.
FinishComplete(r) ==
  /\ <<"complete", r>> \in calls
  /\ calls' = calls \ {<<"complete", r>>}
  /\ IF status[r] # "open" \/ Cardinality(Waiting(r)) < Size
     THEN UNCHANGED <<round, status, st, overdue>>
     ELSE /\ Unnoticed(r) = {} \/ Bug = "ignoreOverdue"
          /\ status' = [status EXCEPT ![r] = "completed"]
          /\ round' = round + 1
          /\ IF Bug = "wakeOne"
             THEN \E t \in Waiting(r) : /\ st' = [st EXCEPT ![t] = "released"]
                                        /\ overdue' = overdue \ {t}
             ELSE /\ st' = [t \in Tasks |-> IF t \in Waiting(r) THEN "released" ELSE st[t]]
                  /\ overdue' = overdue \ Waiting(r)
  /\ UNCHANGED <<cause, closed, at>>

\* Resetting breaks an occupied round, ends its waits and only then opens the next, unless a listener did.
FinishReset(r) ==
  /\ <<"reset", r>> \in calls
  /\ \/ /\ status[r] = "open"
        /\ Unnoticed(r) = {} \/ Bug = "hideCause"
        /\ Break(r, "reset")
        /\ UNCHANGED <<round, calls>>
     \/ /\ status[r] # "open" /\ Waiting(r) = {}
        /\ calls' = calls \ {<<"reset", r>>}
        /\ round' = IF round = r /\ status[r] = "broken" /\ ~closed THEN round + 1 ELSE round
        /\ UNCHANGED <<status, cause>>
  /\ UNCHANGED <<closed, st, at, overdue>>

FinishClose(r) ==
  /\ <<"close", r>> \in calls
  /\ status[r] # "open" \/ Unnoticed(r) = {}
  /\ calls' = calls \ {<<"close", r>>}
  /\ closed' = TRUE
  /\ status' = IF status[round] = "open" THEN [status EXCEPT ![round] = "closed"] ELSE status
  /\ UNCHANGED <<round, cause, st, at, overdue>>

\* Once the unnoticed interruptions have gone, a broken or closed round ends all the others together.
EndPeers(r) ==
  /\ status[r] \in {"broken", "closed"} /\ Waiting(r) # {} /\ Unnoticed(r) = {}
  /\ st' = [t \in Tasks |-> IF t \in Waiting(r) THEN status[r] ELSE st[t]]
  /\ UNCHANGED <<round, status, cause, closed, calls, at, overdue>>

\* What a call in progress does next.
Sweep ==
  \/ \E r \in All : FinishComplete(r) \/ FinishReset(r) \/ FinishClose(r) \/ EndPeers(r)
  \/ \E t \in overdue : (calls # {} \/ status[at[t]] # "open") /\ Interrupt(t)

Next ==
  \/ \E t \in Tasks : \/ Arrive(t) \/ ArriveInterrupted(t) \/ FailArrival(t) \/ Resume(t)
                      \/ Expire(t) \/ Interrupt(t) \/ LateNotification(t)
  \/ \E r \in All : FinishComplete(r) \/ FinishReset(r) \/ FinishClose(r) \/ EndPeers(r)
  \/ Reset \/ Close

\* The host keeps running microtasks and abort listeners return, so calls in progress finish.
\* Nothing obliges a caller to arrive, reset or close, or a wait to be interrupted.
Fairness == WF_vars(Sweep) /\ \A t \in Tasks : WF_vars(FailArrival(t)) /\ WF_vars(Resume(t))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

TypeOK == /\ round \in All
          /\ status \in [All -> Statuses]
          /\ cause \in [All -> Tasks \cup {"none", "reset"}]
          /\ closed \in BOOLEAN
          /\ calls \subseteq (Kinds \X All)
          /\ st \in [Tasks -> States]
          /\ at \in [Tasks -> All \cup {0}]
          /\ overdue \subseteq {t \in Tasks : st[t] = "waiting"}

\* Participants share the outcome of their round. None succeeds in a round that failed another.
SharedOutcome ==
  \A t \in Tasks : at[t] # 0 =>
    /\ st[t] = "released" => status[at[t]] = "completed"
    /\ st[t] = "broken" => status[at[t]] = "broken"
    /\ st[t] = "interrupted" => status[at[t]] = "broken" \/ status[at[t]] = "closed"

\* A round completes with exactly the required number of participants and releases them all in one step.
ReleasedTogether ==
  [][\A r \in All : status[r] = "open" /\ status'[r] = "completed" =>
       /\ Cardinality(Waiting(r)) = Size
       /\ \A t \in Waiting(r) : st'[t] = "released"]_vars

\* The outcome and cause of a round that is over never change.
OutcomeFinal ==
  [][\A r \in All : status[r] # "open" => status'[r] = status[r] /\ cause'[r] = cause[r]]_vars

\* Every round before the current one is over, so nobody can still be waiting for it to complete.
Isolation == \A r \in All : r < round => status[r] \in {"completed", "broken"}

\* A caller only starts to wait in the current round, and only while that round is open.
BrokenRefuses ==
  [][\A t \in Tasks : st[t] = "idle" /\ st'[t] = "waiting" =>
       at'[t] = round /\ status[round] = "open" /\ ~closed]_vars

\* A round is broken only by one of its own participants or a reset.
OwnCause ==
  [][\A r \in All : cause[r] = "none" /\ cause'[r] \in Tasks => at[cause'[r]] = r]_vars

\* An interruption that came before a call wins, even if the barrier had yet to notice it.
InterruptionWins == [][\A t \in overdue : st'[t] \in {"waiting", "interrupted"}]_vars

\* A reset is not blamed for a round that an interruption had already doomed.
FirstCause ==
  [][\A r \in All : cause[r] = "none" /\ cause'[r] = "reset" => Unnoticed(r) = {}]_vars

\* Liveness

\* Calls finish, and nobody is left waiting for a round that is over or has enough participants.
\* There are finitely many rounds, so a wait that never ended would break this for good.
Served ==
  []<>(/\ calls = {}
       /\ \A t \in Tasks : st[t] = "waiting" =>
            status[at[t]] = "open" /\ Cardinality(Waiting(at[t])) < Size)

\* Tasks are interchangeable. Sound for safety alone.
Symmetry == Permutations(Tasks)
=============================================================================
