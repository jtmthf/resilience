---------------------------- MODULE Singleflight ----------------------------
\* Callers that share one flight per key, each of whom can stop waiting independently.
\* Each action is one synchronous turn, so other callers interleave only between actions. Reserving a key
\* and invoking its work are separate actions because the work can use the same key before it returns.
EXTENDS Naturals, FiniteSets

CONSTANTS
  Callers,   \* Each waits for at most one key at a time.
  Keys,
  Stuck,     \* Keys whose work need never finish, even once cancelled.
  Abandons,  \* Whether the last departure requests cancellation, so that later callers wait for a fresh flight.
  Bug        \* "none", or the rule to break. See the uses below.

VARIABLES
  current,    \* The map: each key's flight, or None.
  phase,      \* Each flight's progress.
  keyOf,      \* The key of each flight, or AnyKey while the flight is free.
  cancelled,  \* Flights whose work was asked to stop.
  st,         \* Each caller's progress.
  key,        \* The key each caller requested, or AnyKey while the caller is idle.
  on          \* The flight each joined caller shares, or None.

vars == <<current, phase, keyOf, cancelled, st, key, on>>

\* A flight goes free -> reserved -> running -> done -> free.
\* "done" means that its work finished but a cleanup for it can still run.
Live == {"reserved", "running"}

\* A caller goes idle -> joined -> idle, or idle -> queued -> joined -> idle behind an abandoned flight.
Waiting == {"joined", "queued"}

\* One flight for each key and one that is done, with spares that let a broken rule overlap flights.
None == 0
Flights == 1..(Cardinality(Keys) + 3)

ASSUME Stuck \subseteq Keys /\ Abandons \in BOOLEAN

AnyKey == CHOOSE k \in Keys : TRUE

Init == /\ current = [k \in Keys |-> None]
        /\ phase = [f \in Flights |-> "free"]
        /\ keyOf = [f \in Flights |-> AnyKey]
        /\ cancelled = {}
        /\ st = [c \in Callers |-> "idle"]
        /\ key = [c \in Callers |-> AnyKey]
        /\ on = [c \in Callers |-> None]

-----------------------------------------------------------------------------
Free == {f \in Flights : phase[f] = "free"}
Fresh == CHOOSE f \in Free : \A g \in Free : f <= g

Joined(f) == {c \in Callers : on[c] = f}
Queued(k) == {c \in Callers : st[c] = "queued" /\ key[c] = k}

\* Where the map keeps a key's flight.
Slot(k) == IF Bug = "shareEntry" THEN AnyKey ELSE k

\* The first caller reserves the key. It joins its own flight as any other caller does.
Reserve(c, k) ==
  /\ Free # {}
  /\ phase' = [phase EXCEPT ![Fresh] = "reserved"]
  /\ keyOf' = [keyOf EXCEPT ![Fresh] = k]
  /\ current' = IF Bug = "invokeFirst" THEN current ELSE [current EXCEPT ![Slot(k)] = Fresh]
  /\ st' = [st EXCEPT ![c] = "joined"]
  /\ on' = [on EXCEPT ![c] = Fresh]
  /\ UNCHANGED cancelled

Join(c, k) ==
  /\ st' = [st EXCEPT ![c] = "joined"]
  /\ on' = [on EXCEPT ![c] = current[Slot(k)]]
  /\ UNCHANGED <<current, phase, keyOf, cancelled>>

\* An abandoned flight still holds the key, so the caller waits for the one after it.
Queue(c) ==
  /\ st' = [st EXCEPT ![c] = "queued"]
  /\ UNCHANGED <<current, phase, keyOf, cancelled, on>>

Run(c, k) ==
  /\ st[c] = "idle"
  /\ key' = [key EXCEPT ![c] = k]
  /\ CASE current[Slot(k)] = None -> Reserve(c, k)
       [] current[Slot(k)] \in cancelled /\ Bug # "inheritAbandoned" -> Queue(c)
       [] OTHER -> Join(c, k)

Invoke(f) ==
  /\ phase[f] = "reserved"
  /\ phase' = [phase EXCEPT ![f] = "running"]
  /\ current' = IF Bug = "invokeFirst" THEN [current EXCEPT ![Slot(keyOf[f])] = f] ELSE current
  /\ UNCHANGED <<keyOf, cancelled, st, key, on>>

\* An interruption ends one caller's wait. Only the last departure can concern the work.
Interrupt(c) ==
  LET f == on[c]
      last == st[c] = "joined" /\ Joined(f) = {c}
      stops == st[c] = "joined" /\ Abandons /\ (last \/ Bug = "leaverCancels")
  IN  /\ st[c] \in Waiting
      /\ st' = [st EXCEPT ![c] = "idle"]
      /\ key' = [key EXCEPT ![c] = AnyKey]
      /\ on' = [on EXCEPT ![c] = None]
      /\ cancelled' = IF stops THEN cancelled \cup {f} ELSE cancelled
      /\ current' = IF last /\ Bug = "freeAbandoned"
                    THEN [current EXCEPT ![Slot(key[c])] = None] ELSE current
      /\ UNCHANGED <<phase, keyOf>>

\* The work succeeds or fails. In the same turn the key is freed, every caller of the flight gets the
\* outcome, and callers that waited behind it reserve the key together. Any earlier cleanup is over.
Finish(f) ==
  LET k == keyOf[f]
      next == IF Bug = "strandQueued" THEN {} ELSE Queued(k)
      served == IF Bug = "serveOne" /\ Joined(f) # {}
                THEN {CHOOSE c \in Joined(f) : TRUE} ELSE Joined(f)
  IN  /\ phase[f] = "running"
      /\ next # {} => Free # {}
      /\ phase' = [g \in Flights |-> CASE g = f -> "done"
                                       [] next # {} /\ g = Fresh -> "reserved"
                                       [] phase[g] = "done" -> "free"
                                       [] OTHER -> phase[g]]
      /\ keyOf' = [g \in Flights |-> CASE next # {} /\ g = Fresh -> k
                                       [] phase[g] = "done" -> AnyKey
                                       [] OTHER -> keyOf[g]]
      /\ current' = CASE next # {} -> [current EXCEPT ![Slot(k)] = Fresh]
                      [] Bug = "keepFinished" -> current
                      [] OTHER -> [current EXCEPT ![Slot(k)] = None]
      /\ cancelled' = cancelled \ {f}
      /\ st' = [c \in Callers |-> CASE c \in served -> "idle"
                                    [] c \in next -> "joined"
                                    [] OTHER -> st[c]]
      /\ on' = [c \in Callers |-> CASE c \in served -> None
                                    [] c \in next -> Fresh
                                    [] OTHER -> on[c]]
      /\ key' = [c \in Callers |-> IF c \in served THEN AnyKey ELSE key[c]]

\* A cleanup that runs late. The key can have a new flight by now, which it must leave alone.
Cleanup(f) ==
  /\ phase[f] = "done"
  /\ phase' = [phase EXCEPT ![f] = "free"]
  /\ LET k == Slot(keyOf[f]) IN
     current' = IF current[k] = f \/ Bug = "removeReplacement"
                THEN [current EXCEPT ![k] = None] ELSE current
  /\ keyOf' = [keyOf EXCEPT ![f] = AnyKey]
  /\ UNCHANGED <<cancelled, st, key, on>>

Next == \/ \E c \in Callers : Interrupt(c) \/ \E k \in Keys : Run(c, k)
        \/ \E f \in Flights : Invoke(f) \/ Finish(f) \/ Cleanup(f)

\* The host keeps running microtasks and all work eventually finishes, except that of stuck keys.
\* Nothing obliges a caller to request, a wait to be interrupted or a cleanup to run.
Fairness == \A f \in Flights : /\ WF_vars(Invoke(f))
                               /\ WF_vars(keyOf[f] \notin Stuck /\ Finish(f))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

TypeOK == /\ current \in [Keys -> Flights \cup {None}]
          /\ phase \in [Flights -> Live \cup {"free", "done"}]
          /\ keyOf \in [Flights -> Keys]
          /\ cancelled \subseteq {f \in Flights : phase[f] \in Live}
          /\ st \in [Callers -> Waiting \cup {"idle"}]
          /\ key \in [Callers -> Keys]
          /\ on \in [Callers -> Flights \cup {None}]
          /\ \A c \in Callers : st[c] = "joined" <=> on[c] # None

\* Work for one key never overlaps, whatever flights it has had.
NoOverlap == \A f, g \in Flights :
  f # g /\ phase[f] \in Live /\ phase[g] \in Live => keyOf[f] # keyOf[g]

\* A key keeps its flight until the work finishes, even if every caller has left.
KeyKept == \A f \in Flights : phase[f] \in Live => current[keyOf[f]] = f

\* A key is freed in the turn that finishes its work, so nobody can join a finished flight.
NoFinishedFlight == \A k \in Keys :
  current[k] # None => phase[current[k]] \in Live /\ keyOf[current[k]] = k

\* A joined caller shares outstanding work for its own key. One that queues has abandoned work ahead of it.
NoStrandedCaller == \A c \in Callers :
  /\ st[c] = "joined" => phase[on[c]] \in Live /\ keyOf[on[c]] = key[c]
  /\ st[c] = "queued" => current[key[c]] \in cancelled

\* Work is never asked to stop while anyone waits for it, and nobody joins work that was.
Undisturbed == \A c \in Callers : on[c] \notin cancelled

\* Work that nobody waits for has been asked to stop.
AbandonedStops == Abandons => \A f \in Flights :
  phase[f] \in Live /\ Joined(f) = {} => f \in cancelled

\* Expected to fail, which shows that cleanups do run after a key has been replaced.
NeverReplaced == \A f \in Flights : phase[f] = "done" => current[keyOf[f]] = None

\* Liveness

\* Every wait ends unless its own key is stuck. Other keys make no difference.
Served == \A c \in Callers :
  (st[c] \in Waiting /\ key[c] \notin Stuck) ~> (st[c] = "idle")
=============================================================================
