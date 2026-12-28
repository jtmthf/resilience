----------------------------- MODULE AutoReset -----------------------------
\* Automatic-reset signal, specialized from the handoff in ../semaphore/Permit.tla.
\* An indication is a unit that set() creates and one waiter consumes for good, so nothing releases it.
\* While set() looks for a waiter, it holds the indication as a semaphore holds a reservation.
\* Finding an overdue deadline runs abort listeners, which can use the signal before set() continues.
\* So each iteration of set() is one action, and other calls interleave only between actions.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Tasks,     \* Callers. Each has at most one wait at a time.
  MaxCalls,  \* How many set() calls can be in progress, nested through listeners.
  Bug        \* "none", or the rule to break. See the uses below.

VARIABLES
  remembered,  \* Whether the signal is set.
  calls,       \* set() calls in progress. Each holds one indication.
  queue,       \* Waiting tasks in arrival order.
  st,          \* Each task's progress through a wait.
  overdue,     \* Waiting tasks whose deadline has passed but whose timer is late.
  closed

vars == <<remembered, calls, queue, st, overdue, closed>>

\* idle -> waiting -> fulfilled -> idle
\* "fulfilled" means that the promise has resolved but the caller has yet to resume.
States == {"idle", "waiting", "fulfilled"}

Range(q) == {q[i] : i \in DOMAIN q}
Without(q, t) == SelectSeq(q, LAMBDA u : u # t)

Init == /\ remembered = FALSE
        /\ calls = 0
        /\ queue = <<>>
        /\ st = [t \in Tasks |-> "idle"]
        /\ overdue = {}
        /\ closed = FALSE

-----------------------------------------------------------------------------
\* A remembered indication is consumed at once. Otherwise the caller queues.
Wait(t) == /\ st[t] = "idle" /\ ~closed
           /\ IF remembered
              THEN /\ remembered' = (Bug = "keepSet")
                   /\ st' = [st EXCEPT ![t] = "fulfilled"]
                   /\ UNCHANGED queue
              ELSE /\ queue' = Append(queue, t)
                   /\ st' = [st EXCEPT ![t] = "waiting"]
                   /\ UNCHANGED remembered
           /\ UNCHANGED <<calls, overdue, closed>>

Resume(t) == /\ st[t] = "fulfilled"
             /\ st' = [st EXCEPT ![t] = "idle"]
             /\ UNCHANGED <<remembered, calls, queue, overdue, closed>>

Expire(t) == /\ st[t] = "waiting" /\ t \notin overdue
             /\ overdue' = overdue \cup {t}
             /\ UNCHANGED <<remembered, calls, queue, st, closed>>

\* Remove a waiter that was interrupted.
Leave(t) == /\ queue' = Without(queue, t)
            /\ st' = [st EXCEPT ![t] = "idle"]
            /\ overdue' = overdue \ {t}

\* Interrupting a fulfilled wait changes nothing, so it needs no action.
Interrupt(t) ==
  \/ st[t] = "waiting" /\ Leave(t) /\ UNCHANGED <<remembered, calls, closed>>
  \/ /\ st[t] = "fulfilled" /\ Bug = "restoreConsumed"
     /\ st' = [st EXCEPT ![t] = "idle"]
     /\ remembered' = TRUE
     /\ UNCHANGED <<calls, queue, overdue, closed>>

\* Start a set() call.
Set == /\ ~closed /\ calls < MaxCalls
       /\ calls' = calls + 1
       /\ UNCHANGED <<remembered, queue, st, overdue, closed>>

\* One iteration of a set() call. Calls are interchangeable, so the model does not order them.
Deliver ==
  /\ calls > 0
  /\ UNCHANGED closed
  /\ IF queue = <<>>
     THEN \* Sets that nobody consumes coalesce. Closing discards the indication.
          /\ calls' = calls - 1
          /\ remembered' = ~closed
          /\ UNCHANGED <<queue, st, overdue>>
     ELSE LET t == IF Bug = "newestFirst" THEN queue[Len(queue)] ELSE Head(queue) IN
          IF t \in overdue /\ Bug # "ignoreOverdue"
          THEN \* The interruption came first, so the call keeps the indication for the next waiter.
               /\ Leave(t)
               /\ calls' = IF Bug \in {"loseIndication", "strandNext"} THEN calls - 1 ELSE calls
               /\ remembered' = (remembered \/ Bug = "strandNext")
          ELSE /\ calls' = calls - 1
               /\ queue' = Without(queue, t)
               /\ st' = [st EXCEPT ![t] = "fulfilled"]
               /\ overdue' = overdue \ {t}
               /\ UNCHANGED remembered

\* Reset forgets a remembered indication. A set() still in progress takes effect afterwards.
Reset == /\ remembered
         /\ remembered' = FALSE
         /\ UNCHANGED <<calls, queue, st, overdue, closed>>

Close == /\ ~closed
         /\ closed' = TRUE
         /\ remembered' = FALSE
         /\ queue' = <<>>
         /\ st' = [t \in Tasks |-> IF st[t] = "waiting" THEN "idle" ELSE st[t]]
         /\ overdue' = {}
         /\ UNCHANGED calls

Next == \/ \E t \in Tasks : Wait(t) \/ Resume(t) \/ Expire(t) \/ Interrupt(t)
        \/ Set \/ Deliver \/ Reset \/ Close

\* The host keeps running microtasks and abort listeners return, so set() calls finish.
\* Nothing obliges a caller to wait, set, reset or close, or a wait to be interrupted.
Fairness == WF_vars(Deliver) /\ \A t \in Tasks : WF_vars(Resume(t))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

TypeOK == /\ remembered \in BOOLEAN /\ closed \in BOOLEAN
          /\ calls \in 0..MaxCalls
          /\ st \in [Tasks -> States]
          /\ Range(queue) = {t \in Tasks : st[t] = "waiting"}
          /\ Len(queue) = Cardinality(Range(queue))
          /\ overdue \subseteq Range(queue)

\* Indications that no waiter has consumed.
Held == calls + (IF remembered THEN 1 ELSE 0)
Woken == {t \in Tasks : st[t] # "fulfilled" /\ st'[t] = "fulfilled"}

\* Only set() creates an indication, and waking a waiter uses up exactly one.
NoDuplication ==
  [][/\ Held' > Held => Set
     /\ Woken # {} => Cardinality(Woken) = 1 /\ Held' = Held - 1]_vars

\* An indication lasts until it wakes a waiter, joins one already remembered, or is reset or closed.
NoLoss ==
  [][Held' < Held => \/ Woken # {}
                     \/ remembered /\ remembered'
                     \/ Reset
                     \/ closed']_vars

\* Nobody waits while an indication is remembered.
NoStrandedWaiter == remembered => queue = <<>>

\* An interruption that comes before commitment wins, even if its timer is late.
InterruptionWins == [][Woken \cap overdue = {}]_vars

\* A waiter is woken only once everyone ahead of it has left the queue.
ArrivalOrder ==
  [][\A i \in DOMAIN queue : \A t \in Woken :
       (\A j \in 1..i : queue[j] # t) => st'[queue[i]] # "waiting"]_vars

\* Liveness

\* If the signal keeps being set, every wait ends.
Served == []<><<Set>>_vars => \A t \in Tasks : (st[t] = "waiting") ~> (st[t] # "waiting")
=============================================================================
