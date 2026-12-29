--------------------------- MODULE KeyedSemaphore ---------------------------
\* A semaphore per key, whose entry in a map exists only while somebody uses it. One unit makes it a mutex.
\* Each entry hands over its units as the semaphore in ../semaphore/Permit.tla does. This module adds
\* the map: which entry is current for a key, when it is reclaimed and what replaces it.
\* Each action is one synchronous turn, so other callers interleave only between actions.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Tasks,  \* Callers. Each has at most one request or permit at a time.
  Keys,
  Capacity,  \* Units that every key has. The same for all of them.
  Weights,   \* Weights a request can choose. {1} gives unit permits.
  Stuck,     \* Keys whose owners need never release.
  Bug        \* "none", or the rule to break. See the uses below.

VARIABLES
  current,  \* The map: each key's entry, or None.
  queue,    \* Each entry's waiting tasks in arrival order.
  st,       \* Each task's progress through acquisition.
  key,      \* The key each task last requested. Means nothing while the task is idle.
  entry,    \* The entry each task still refers to, or None.
  weight,   \* Weight requested or owned by each task, otherwise 0.
  closed

vars == <<current, queue, st, key, entry, weight, closed>>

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

ASSUME /\ Stuck \subseteq Keys
       /\ Capacity \in Nat /\ Weights \subseteq 1..Capacity

RECURSIVE Sum(_)
Sum(S) == IF S = {} THEN 0 ELSE LET t == CHOOSE t \in S : TRUE IN weight[t] + Sum(S \ {t})
Range(q) == {q[i] : i \in DOMAIN q}
Without(q, t) == SelectSeq(q, LAMBDA u : u # t)
Reverse(q) == [i \in DOMAIN q |-> q[Len(q) + 1 - i]]
AnyKey == CHOOSE k \in Keys : TRUE

Init == /\ current = [k \in Keys |-> None]
        /\ queue = [e \in Entries |-> <<>>]
        /\ st = [t \in Tasks |-> "idle"]
        /\ key = [t \in Tasks |-> AnyKey]
        /\ entry = [t \in Tasks |-> None]
        /\ weight = [t \in Tasks |-> 0]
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

\* Units of the entry that are owned or reserved.
Load(e) == Sum({t \in Tasks : entry[t] = e /\ st[t] \in Admitted})

Fits(e, w) == queue[e] = <<>> /\ Load(e) + w <= Capacity

Request(t, k, w, state) == /\ st[t] = "idle" /\ ~closed
                           /\ st' = [st EXCEPT ![t] = state]
                           /\ key' = [key EXCEPT ![t] = k]
                           /\ entry' = [entry EXCEPT ![t] = EntryFor(k)]
                           /\ weight' = [weight EXCEPT ![t] = w]
                           /\ current' = [current EXCEPT ![Slot(k)] = EntryFor(k)]
                           /\ UNCHANGED closed

\* An immediate acquisition returns a fulfilled promise. Otherwise the caller queues.
Acquire(t, k, w) == LET e == EntryFor(k) IN
                    IF Fits(e, w)
                    THEN Request(t, k, w, "fulfilled") /\ UNCHANGED queue
                    ELSE Request(t, k, w, "waiting") /\ queue' = [queue EXCEPT ![e] = Append(@, t)]

\* Contention returns undefined and changes nothing.
TryAcquire(t, k, w) == Fits(EntryFor(k), w) /\ Request(t, k, w, "holding") /\ UNCHANGED queue

Fulfill(t) == /\ st[t] = "reserved"
              /\ st' = [st EXCEPT ![t] = "fulfilled"]
              /\ UNCHANGED <<current, queue, key, entry, weight, closed>>

Resume(t) == /\ st[t] = "fulfilled"
             /\ st' = [st EXCEPT ![t] = "holding"]
             /\ UNCHANGED <<current, queue, key, entry, weight, closed>>

\* End t's wait or ownership. Whoever now fits is admitted in arrival order, stopping at the first that does
\* not. The key is reclaimed at once if nobody else uses it.
Leave(t) ==
  LET e == entry[t]
      rest == Without(queue[e], t)
      order == IF Bug = "newestFirst" THEN Reverse(rest) ELSE rest
      LoadWith(n) == Sum({u \in Tasks \ {t} : entry[u] = e /\ st[u] \in Admitted}
                         \cup {order[i] : i \in 1..n})
      n == CHOOSE n \in 0..Len(order) :
             /\ LoadWith(n) <= Capacity
             /\ n = Len(order) \/ LoadWith(n + 1) > Capacity
      granted == {order[i] : i \in 1..n}
      reclaims == CASE Bug = "ignoreReserved" -> st[t] = "holding"
                    [] Bug = "ignoreOwner" /\ st[t] = "waiting" -> rest = <<>>
                    [] Bug = "soleOwner" /\ st[t] \in Admitted -> rest = <<>>
                    [] Bug = "leakGrant" /\ st[t] = "reserved" -> FALSE
                    [] OTHER -> ~\E u \in Tasks \ {t} : entry[u] = e /\ st[u] \in Using
  IN  /\ queue' = [queue EXCEPT ![e] = SelectSeq(rest, LAMBDA u : u \notin granted)]
      /\ st' = [u \in Tasks |-> CASE u = t -> "ended"
                                  [] u \in granted -> "reserved"
                                  [] OTHER -> st[u]]
      /\ weight' = [weight EXCEPT ![t] = 0]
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
  /\ UNCHANGED <<queue, key, weight, closed>>

\* Closing rejects waiters and reclaims reservations on every key. Owners keep their permits and keys.
Close ==
  LET Keeps(t) == st[t] \in (IF Bug = "closeKeepsReserved" THEN Admitted ELSE Owned) IN
  /\ ~closed
  /\ closed' = TRUE
  /\ queue' = [e \in Entries |-> <<>>]
  /\ st' = [t \in Tasks |-> IF st[t] \in {"waiting", "reserved"} THEN "ended" ELSE st[t]]
  /\ weight' = [t \in Tasks |-> IF st[t] \in Owned THEN weight[t] ELSE 0]
  /\ current' = [k \in Keys |->
       IF \E t \in Tasks : entry[t] = current[k] /\ Keeps(t) THEN current[k] ELSE None]
  /\ UNCHANGED <<key, entry>>

Next == \/ \E t \in Tasks : \/ \E k \in Keys, w \in Weights : Acquire(t, k, w) \/ TryAcquire(t, k, w)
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
          /\ weight \in [Tasks -> Weights \cup {0}]
          /\ \A t \in Tasks : weight[t] > 0 <=> st[t] \in Using
          /\ \A t \in Tasks : st[t] = "idle" <=> entry[t] = None
          /\ \A e \in Entries :
               /\ Range(queue[e]) = {t \in Tasks : st[t] = "waiting" /\ entry[t] = e}
               /\ Len(queue[e]) = Cardinality(Range(queue[e]))

\* The callers admitted to a key fit its capacity together, whatever entries it has had.
WithinCapacity == \A k \in Keys :
  Sum({t \in Tasks : key[t] = k /\ st[t] \in Admitted}) <= Capacity

\* A key keeps its entry through ownership, reservation and waiting.
KeyKept == \A t \in Tasks : st[t] \in Using => current[key[t]] = entry[t]

\* A key is reclaimed in the turn that ends its last use.
NoIdleKey == \A k \in Keys : current[k] # None => Used(current[k])

\* The first caller waits only while those admitted to its own key leave too little for it.
NoStrandedHead == \A e \in Entries : queue[e] # <<>> =>
  LET t == Head(queue[e]) IN
  Sum({u \in Tasks : key[u] = key[t] /\ st[u] \in Admitted}) + weight[t] > Capacity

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
