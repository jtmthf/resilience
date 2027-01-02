------------------------------- MODULE Drain -------------------------------
\* Reversible drain. Participants come and go until a cycle closes registration, and the cycle is drained
\* once none are left. Resuming ends an unfinished cycle and opens registration again. Closing is a drain
\* that nobody can resume.
\* A cycle gets its result in the same step as the change that caused it. Telling its observers first looks
\* for waits whose deadline has passed. That runs abort listeners, which can use the controller, so telling
\* them is a later action and other calls interleave.
EXTENDS Naturals, FiniteSets

CONSTANTS
  Workers,    \* Participants. Each can register again after it has released.
  Observers,  \* Callers of drain(). Each has at most one wait at a time.
  MaxCycles,  \* How many cycles can begin. Bounds the state space only.
  Bug         \* "none", or the rule to break. See the uses below.

VARIABLES
  intake,   \* Whether registration is open. See Intakes.
  live,     \* Workers that hold a registration they have yet to release.
  count,    \* How many participants the controller believes there are.
  cycle,    \* The number of the latest cycle. Zero before the first.
  result,   \* What became of each cycle.
  told,     \* Cycles whose observers have been told.
  st,       \* Each observer's progress through a wait.
  at,       \* The cycle that each observer asked about.
  got,      \* The result that each observer received.
  overdue,  \* Waiting observers whose deadline passed before their cycle ended, but whose timer is late.
  peek      \* What a broken drain() saw before it closed registration.

vars == <<intake, live, count, cycle, result, told, st, at, got, overdue, peek>>

Intakes == {"open", "paused", "closed"}
Cycles == 1..MaxCycles
Results == {"none", "pending", "drained", "resumed"}

\* idle -> waiting -> fulfilled or interrupted -> idle
Ended == {"fulfilled", "interrupted"}
States == {"idle", "waiting"} \cup Ended

Waiting == {o \in Observers : st[o] = "waiting"}
Pending == cycle > 0 /\ result[cycle] = "pending"

Init == /\ intake = "open"
        /\ live = {}
        /\ count = 0
        /\ cycle = 0
        /\ result = [c \in Cycles |-> "none"]
        /\ told = {}
        /\ st = [o \in Observers |-> "idle"]
        /\ at = [o \in Observers |-> 0]
        /\ got = [o \in Observers |-> "none"]
        /\ overdue = {}
        /\ peek = "none"

-----------------------------------------------------------------------------
\* Participants

Register(w) == /\ w \notin live
               /\ intake = "open" \/ (intake = "paused" /\ Bug = "registerLate")
               /\ live' = live \cup {w}
               /\ count' = count + 1
               /\ UNCHANGED <<intake, cycle, result, told, st, at, got, overdue, peek>>

\* The last release drains the cycle in the same step.
Leave(remaining) ==
  /\ count' = remaining
  /\ result' = IF Pending /\ remaining = 0 /\ Bug # "drainQuietly"
               THEN [result EXCEPT ![cycle] = "drained"] ELSE result

Release(w) == /\ w \in live
              /\ live' = live \ {w}
              /\ Leave(count - 1)
              /\ UNCHANGED <<intake, cycle, told, st, at, got, overdue, peek>>

\* Releasing a registration twice. The second release must change nothing, so it needs no action otherwise.
ReleaseAgain(w) == /\ Bug = "releaseTwice" /\ w \notin live /\ count > 0
                   /\ Leave(count - 1)
                   /\ UNCHANGED <<intake, live, cycle, told, st, at, got, overdue, peek>>

-----------------------------------------------------------------------------
\* The controller

\* Closes registration and looks for participants in one step.
Begin(next, empty) ==
  /\ cycle < MaxCycles
  /\ intake' = next
  /\ cycle' = cycle + 1
  /\ result' = [result EXCEPT ![cycle + 1] = IF empty THEN "drained" ELSE "pending"]

Drain == /\ intake = "open"
         /\ IF Bug = "countFirst"
            THEN \/ /\ peek = "none"
                    /\ peek' = IF count = 0 THEN "empty" ELSE "busy"
                    /\ UNCHANGED <<intake, cycle, result>>
                 \/ /\ peek # "none"
                    /\ Begin("paused", peek = "empty")
                    /\ peek' = "none"
            ELSE Begin("paused", count = 0) /\ UNCHANGED peek
         /\ UNCHANGED <<live, count, told, st, at, got, overdue>>

Resume == /\ intake = "paused" \/ (intake = "closed" /\ Bug = "resumeClosed")
          /\ intake' = "open"
          /\ LET ends == (Pending /\ Bug # "resumeQuietly") \/ Bug = "rewriteResult"
             IN result' = IF ends THEN [result EXCEPT ![cycle] = "resumed"] ELSE result
          /\ live' = IF Bug = "forgetParticipants" THEN {} ELSE live
          /\ count' = IF Bug = "forgetParticipants" THEN 0 ELSE count
          /\ UNCHANGED <<cycle, told, st, at, got, overdue, peek>>

\* Closing during a cycle only makes it permanent.
Close == /\ intake # "closed"
         /\ IF intake = "open"
            THEN Begin("closed", count = 0)
            ELSE intake' = "closed" /\ UNCHANGED <<cycle, result>>
         /\ UNCHANGED <<live, count, told, st, at, got, overdue, peek>>

\* Once the overdue waits of a cycle have gone, all its other observers are told together.
Tell(c) ==
  /\ result[c] \in {"drained", "resumed"} /\ c \notin told
  /\ Bug = "ignoreOverdue" \/ \A o \in overdue : at[o] # c
  /\ LET asked == {o \in Waiting : at[o] = c}
         mine == IF Bug = "tellOne" /\ asked # {} THEN {CHOOSE o \in asked : TRUE} ELSE asked
         value == IF Bug = "readLatest" THEN result[cycle] ELSE result[c]
     IN /\ st' = [o \in Observers |-> IF o \in mine THEN "fulfilled" ELSE st[o]]
        /\ got' = [o \in Observers |-> IF o \in mine THEN value ELSE got[o]]
        /\ overdue' = overdue \ mine
  /\ told' = told \cup {c}
  /\ UNCHANGED <<intake, live, count, cycle, result, at, peek>>

-----------------------------------------------------------------------------
\* Observers

\* drain() begins a cycle if none is in progress, which is a Drain just before this step.
Observe(o) == /\ st[o] = "idle" /\ intake # "open"
              /\ at' = [at EXCEPT ![o] = cycle]
              /\ st' = [st EXCEPT ![o] = IF cycle \in told THEN "fulfilled" ELSE "waiting"]
              /\ got' = [got EXCEPT ![o] = IF cycle \in told THEN result[cycle] ELSE "none"]
              /\ UNCHANGED <<intake, live, count, cycle, result, told, overdue, peek>>

Continue(o) == /\ st[o] \in Ended
               /\ st' = [st EXCEPT ![o] = "idle"]
               /\ at' = [at EXCEPT ![o] = 0]
               /\ got' = [got EXCEPT ![o] = "none"]
               /\ UNCHANGED <<intake, live, count, cycle, result, told, overdue, peek>>

\* A deadline that passes once the cycle has its result came too late to win.
\* If the implementation notices it anyway, that is an Interrupt.
Expire(o) == /\ o \in Waiting \ overdue /\ result[at[o]] = "pending"
             /\ overdue' = overdue \cup {o}
             /\ UNCHANGED <<intake, live, count, cycle, result, told, st, at, got, peek>>

Interrupt(o) ==
  /\ o \in Waiting
  /\ st' = [st EXCEPT ![o] = "interrupted"]
  /\ overdue' = overdue \ {o}
  /\ IF Bug = "interruptReleases" /\ live # {}
     THEN \E w \in live : live' = live \ {w} /\ Leave(count - 1)
     ELSE UNCHANGED <<live, count, result>>
  /\ UNCHANGED <<intake, cycle, told, at, got, peek>>

-----------------------------------------------------------------------------
\* What ending a cycle does next.
Sweep(c) == Tell(c) \/ (/\ result[c] \in {"drained", "resumed"}
                        /\ \E o \in overdue : at[o] = c /\ Interrupt(o))

Next == \/ \E w \in Workers : Register(w) \/ Release(w) \/ ReleaseAgain(w)
        \/ \E o \in Observers : Observe(o) \/ Continue(o) \/ Expire(o) \/ Interrupt(o)
        \/ \E c \in Cycles : Tell(c)
        \/ Drain \/ Resume \/ Close

\* The host keeps running microtasks and abort listeners return, so every observer of an ended cycle is told.
\* Nothing obliges a participant to release, or a caller to drain, resume or close.
Fairness == /\ \A c \in Cycles : WF_vars(Sweep(c))
            /\ \A o \in Observers : WF_vars(Continue(o))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

TypeOK == /\ intake \in Intakes
          /\ live \subseteq Workers
          /\ count \in 0..Cardinality(Workers)
          /\ cycle \in 0..MaxCycles
          /\ result \in [Cycles -> Results]
          /\ told \subseteq Cycles
          /\ st \in [Observers -> States]
          /\ at \in [Observers -> 0..MaxCycles]
          /\ got \in [Observers -> Results]
          /\ overdue \subseteq Waiting
          /\ peek \in {"none", "empty", "busy"}

\* The controller counts exactly the registrations that have yet to be released.
Conservation == count = Cardinality(live)

\* While registration stays closed, a cycle is drained exactly when there are no participants.
DrainedIsEmpty == intake # "open" => (result[cycle] = "drained" <=> live = {})

\* Only the latest cycle can be unfinished, and only while registration is closed.
Definite == \A c \in 1..cycle :
  /\ result[c] # "none"
  /\ result[c] = "pending" => c = cycle /\ intake # "open"

\* A cycle keeps its result, whatever happens to later ones.
ResultStands == [][\A c \in Cycles : result[c] \in {"drained", "resumed"} => result'[c] = result[c]]_vars

\* An observer receives the result of the cycle it asked about.
OwnResult == \A o \in Observers : st[o] = "fulfilled" => got[o] = result[at[o]]

\* Opening registration again leaves every participant in place.
Carried == [][intake # "open" /\ intake' = "open" => live' = live]_vars

\* Interrupting an observer changes neither the participants nor any cycle.
Independence ==
  [][\A o \in Waiting : st'[o] = "interrupted" =>
       /\ UNCHANGED <<intake, live, count, cycle, result>>
       /\ \A p \in Observers \ {o} : st'[p] = st[p]]_vars

\* An interruption that came before the cycle ended wins, even if its timer is late.
InterruptionWins == [][\A o \in overdue : st'[o] \in {"waiting", "interrupted"}]_vars

ClosedForever == [][intake = "closed" => intake' = "closed"]_vars

\* Liveness

\* Once a cycle has ended, every wait for it ends.
Served == \A o \in Observers :
  (st[o] = "waiting" /\ result[at[o]] # "pending") ~> (st[o] # "waiting")
=============================================================================
