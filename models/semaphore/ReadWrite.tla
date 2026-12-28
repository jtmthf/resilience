----------------------------- MODULE ReadWrite -----------------------------
\* A read-write lock on the semaphore in Permit.tla. A read takes one unit and a write takes them all.
\* The actions and fairness assumptions are the semaphore's. This module adds what they mean for a lock.
EXTENDS Permit

\* As many units as callers, so that only a writer can make a reader wait.
Units == Cardinality(Tasks)

ASSUME /\ Units > 1
       /\ Capacities = {Units}
       /\ Weights = {1, Units}

\* Callers admitted in each mode, including those whose promise has yet to fulfill.
Admitted(w) == {t \in Tasks : st[t] \in Owned \cup {"reserved"} /\ weight[t] = w}
Readers == Admitted(1)
Writers == Admitted(Units)

-----------------------------------------------------------------------------
\* Safety

\* A writer shares the lock with nobody.
Exclusion == Writers = {} \/ (Readers = {} /\ Cardinality(Writers) = 1)

\* A reader waits at the head only for a writer, so consecutive readers are admitted together.
ReadersBatched == queue # <<>> /\ weight[Head(queue)] = 1 => Writers # {}

\* A writer waits at the head only while somebody else has the lock.
WriterNotIdle == queue # <<>> /\ weight[Head(queue)] = Units => Readers \cup Writers # {}

\* Nobody, reader or writer, is admitted past a writer that keeps waiting.
WriterNotPassed ==
  [][\A i \in DOMAIN queue, t \in Tasks :
       /\ weight[queue[i]] = Units /\ st'[queue[i]] = "waiting"
       /\ t \notin Readers \cup Writers /\ t \in (Readers \cup Writers)'
       => \E j \in 1..(i - 1) : queue[j] = t]_vars

\* Expected to fail, which shows that readers do share the lock.
NeverShared == Cardinality(Readers) < 2

\* Liveness

\* Every wait ends. Unlike Served, this needs no assumption about capacity, because every request fits.
EveryoneServed == \A t \in Tasks : (st[t] = "waiting") ~> (st[t] \notin Pending)
=============================================================================
