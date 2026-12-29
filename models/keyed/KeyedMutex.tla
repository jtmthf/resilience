----------------------------- MODULE KeyedMutex -----------------------------
\* A mutex per key, whose entry in a map exists only while somebody uses it.
\* Each entry hands over its one unit as the semaphore in ../semaphore/Permit.tla does. This module adds
\* the map: which entry is current for a key, when it is reclaimed and what replaces it.
\* Each action is one synchronous turn, so other callers interleave only between actions.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Tasks,  \* Callers. Each has at most one request or permit at a time.
  Keys,
  Stuck,  \* Keys whose owners need never release.
  Bug     \* "none", or the rule to break. See the uses below.

VARIABLES
  current,  \* The map: each key's entry, or None.
  queue,    \* Each entry's waiting tasks in arrival order.
  st,       \* Each task's progress through acquisition.
  key,      \* The key each task last requested. Means nothing while the task is idle.
  entry,    \* The entry each task still refers to, or None.
  closed

vars == <<current, queue, st, key, entry, closed>>

\* idle -> waiting -> reserved -> fulfilled -> holding -> ended -> idle
\* "fulfilled" means that the promise has resolved but the caller has yet to resume.
\* "ended" means that the wait or ownership is over but a cleanup for it can still run.
States == {"idle", "waiting", "reserved", "fulfilled", "holding", "ended"}
Owned == {"fulfilled", "holding"}
Admitted == Owned \cup {"reserved"}
Using == Admitted \cup {"waiting"}

\* Enough identities that a new entry never shares one that a task still refers to.
None == 0
Entries == 1..(Cardinality(Tasks) + Cardinality(Keys))

ASSUME Stuck \subseteq Keys

Range(q) == {q[i] : i \in DOMAIN q}
Without(q, t) == SelectSeq(q, LAMBDA u : u # t)
AnyKey == CHOOSE k \in Keys : TRUE

Init == /\ current = [k \in Keys |-> None]
        /\ queue = [e \in Entries |-> <<>>]
        /\ st = [t \in Tasks |-> "idle"]
        /\ key = [t \in Tasks |-> AnyKey]
        /\ entry = [t \in Tasks |-> None]
        /\ closed = FALSE

-----------------------------------------------------------------------------
\* Where the map keeps a key's entry.
Slot(k) == IF Bug = "shareEntry" THEN AnyKey ELSE k

Fresh == CHOOSE e \in Entries :
  /\ \A k \in Keys : current[k] # e
  /\ \A t \in Tasks : entry[t] # e
  /\ \A f \in 1..(e - 1) : (\E k \in Keys : current[k] = f) \/ (\E t \in Tasks : entry[t] = f)

EntryFor(k) == IF current[Slot(k)] = None THEN Fresh ELSE current[Slot(k)]

\* Whether anybody owns, has reserved or waits for the entry.
Used(e) == \E t \in Tasks : entry[t] = e /\ st[t] \in Using

Request(t, k, state) == /\ st[t] = "idle" /\ ~closed
                        /\ st' = [st EXCEPT ![t] = state]
                        /\ key' = [key EXCEPT ![t] = k]
                        /\ entry' = [entry EXCEPT ![t] = EntryFor(k)]
                        /\ current' = [current EXCEPT ![Slot(k)] = EntryFor(k)]
                        /\ UNCHANGED closed

\* An immediate acquisition returns a fulfilled promise. Otherwise the caller queues.
Acquire(t, k) == LET e == EntryFor(k) IN
                 IF Used(e)
                 THEN Request(t, k, "waiting") /\ queue' = [queue EXCEPT ![e] = Append(@, t)]
                 ELSE Request(t, k, "fulfilled") /\ UNCHANGED queue

\* Contention returns undefined and changes nothing.
TryAcquire(t, k) == ~Used(EntryFor(k)) /\ Request(t, k, "holding") /\ UNCHANGED queue

Fulfill(t) == /\ st[t] = "reserved"
              /\ st' = [st EXCEPT ![t] = "fulfilled"]
              /\ UNCHANGED <<current, queue, key, entry, closed>>

Resume(t) == /\ st[t] = "fulfilled"
             /\ st' = [st EXCEPT ![t] = "holding"]
             /\ UNCHANGED <<current, queue, key, entry, closed>>

\* End t's wait or ownership. The unit it held goes to the next waiter, or the key is reclaimed at once.
Leave(t) ==
  LET e == entry[t]
      rest == Without(queue[e], t)
      next == IF Bug = "newestFirst" THEN rest[Len(rest)] ELSE Head(rest)
      grants == st[t] \in Admitted /\ rest # <<>>
      reclaims == CASE Bug = "ignoreReserved" -> st[t] = "holding"
                    [] Bug = "ignoreOwner" /\ st[t] = "waiting" -> rest = <<>>
                    [] Bug = "leakGrant" /\ st[t] = "reserved" -> FALSE
                    [] OTHER -> st[t] \in Admitted /\ rest = <<>>
  IN  /\ queue' = [queue EXCEPT ![e] = IF grants THEN Without(rest, next) ELSE rest]
      /\ st' = [u \in Tasks |-> CASE u = t -> "ended"
                                  [] grants /\ u = next -> "reserved"
                                  [] OTHER -> st[u]]
      /\ current' = IF reclaims THEN [current EXCEPT ![Slot(key[t])] = None] ELSE current
      /\ UNCHANGED <<key, entry, closed>>

\* Interrupting an owner changes nothing, so it needs no action.
Interrupt(t) == st[t] \in {"waiting", "reserved"} /\ Leave(t)

Release(t) == st[t] = "holding" /\ Leave(t)

\* A check or disposal that runs late. The key can have a new entry by now, which it must leave alone.
Cleanup(t) ==
  /\ st[t] = "ended"
  /\ LET k == Slot(key[t]) IN
     current' = IF ~Used(entry[t]) /\ (current[k] = entry[t] \/ Bug = "removeReplacement")
                THEN [current EXCEPT ![k] = None] ELSE current
  /\ st' = [st EXCEPT ![t] = "idle"]
  /\ entry' = [entry EXCEPT ![t] = None]
  /\ UNCHANGED <<queue, key, closed>>

\* Closing rejects waiters and reclaims reservations on every key. Owners keep their permits and keys.
Close ==
  LET Keeps(t) == st[t] \in (IF Bug = "closeKeepsReserved" THEN Admitted ELSE Owned) IN
  /\ ~closed
  /\ closed' = TRUE
  /\ queue' = [e \in Entries |-> <<>>]
  /\ st' = [t \in Tasks |-> IF st[t] \in {"waiting", "reserved"} THEN "ended" ELSE st[t]]
  /\ current' = [k \in Keys |->
       IF \E t \in Tasks : entry[t] = current[k] /\ Keeps(t) THEN current[k] ELSE None]
  /\ UNCHANGED <<key, entry>>

Next == \/ \E t \in Tasks : \/ \E k \in Keys : Acquire(t, k) \/ TryAcquire(t, k)
                            \/ Fulfill(t) \/ Resume(t) \/ Interrupt(t) \/ Release(t) \/ Cleanup(t)
        \/ Close

\* The host keeps running microtasks and every owner eventually finishes, except those of stuck keys.
\* Nothing obliges a caller to request, a wait to be interrupted, a cleanup to run or anyone to close.
Fairness == \A t \in Tasks : /\ WF_vars(Fulfill(t))
                             /\ WF_vars(Resume(t))
                             /\ WF_vars(key[t] \notin Stuck /\ Release(t))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* Safety

TypeOK == /\ current \in [Keys -> Entries \cup {None}]
          /\ st \in [Tasks -> States] /\ key \in [Tasks -> Keys]
          /\ entry \in [Tasks -> Entries \cup {None}] /\ closed \in BOOLEAN
          /\ \A t \in Tasks : st[t] = "idle" <=> entry[t] = None
          /\ \A e \in Entries :
               /\ Range(queue[e]) = {t \in Tasks : st[t] = "waiting" /\ entry[t] = e}
               /\ Len(queue[e]) = Cardinality(Range(queue[e]))

\* At most one caller is admitted to a key, whatever entries it has had.
Exclusion == \A t, u \in Tasks :
  t # u /\ key[t] = key[u] /\ st[t] \in Admitted => st[u] \notin Admitted

\* A key keeps its entry through ownership, reservation and waiting.
KeyKept == \A t \in Tasks : st[t] \in Using => current[key[t]] = entry[t]

\* A key is reclaimed in the turn that ends its last use.
NoIdleKey == \A k \in Keys : current[k] # None => Used(current[k])

\* A caller waits only while another is admitted to the same key.
NoStrandedWaiter == \A t \in Tasks : st[t] = "waiting" =>
  \E u \in Tasks : key[u] = key[t] /\ st[u] \in Admitted

\* Nobody is admitted to a key ahead of a caller that arrived earlier and keeps waiting.
ArrivalOrder ==
  [][\A t, u \in Tasks :
       /\ st[t] \notin Admitted /\ st'[t] \in Admitted
       /\ st[u] = "waiting" /\ st'[u] = "waiting" /\ key'[t] = key[u]
       => /\ st[t] = "waiting" /\ entry[t] = entry[u]
          /\ \E i, j \in DOMAIN queue[entry[u]] :
               i < j /\ queue[entry[u]][i] = t /\ queue[entry[u]][j] = u]_vars

\* Only its owner can end ownership.
OwnershipKept ==
  [][\A t \in Tasks : st[t] \in Owned /\ st'[t] \notin Owned => Release(t)]_vars

\* Expected to fail, which shows that cleanups do run after a key has been replaced.
NeverReplaced == \A t \in Tasks :
  st[t] = "ended" => current[key[t]] \in {None, entry[t]}

\* Liveness

\* Every wait ends unless its own key is stuck. Other keys make no difference.
Served == \A t \in Tasks :
  (st[t] = "waiting" /\ key[t] \notin Stuck) ~> (st[t] \notin {"waiting", "reserved"})
=============================================================================
