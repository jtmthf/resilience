------------------------------- MODULE Order -------------------------------
\* Consumer order for the queue in Fifo.tla. Items leave by rank, and by arrival if their ranks are equal.
\* The rank of an item is found by comparing it with buffered ones as it is accepted. Comparing is
\* application code that can fail, but cannot use the queue, so ranking and accepting are one action.
\* A failure while an enqueue starts changes nothing. One while the loop accepts the item of a waiting producer
\* has no other caller to tell, so it ends the wait of that producer, who keeps the item.
EXTENDS Fifo

CONSTANT Ranks  \* Higher ranks leave first.

VARIABLE rank   \* The rank that each item will have. Chosen at the start and never changed.

rvars == <<vars, rank>>

RInit == Init /\ rank \in [1..MaxItems -> Ranks]

\* The buffer in the order that items will leave. A new item goes behind all that rank as high.
Ahead(m, n) == IF Bug = "newestTie" THEN rank[m] > rank[n] ELSE rank[m] >= rank[n]
Ranked(n) == IF Bug = "ignoreRank" THEN Append(buffer, n)
             ELSE SelectSeq(buffer, LAMBDA m : Ahead(m, n)) \o <<n>>
                  \o SelectSeq(buffer, LAMBDA m : ~Ahead(m, n))

RAccept(w) == /\ sent < MaxItems
              /\ sent' = sent + 1
              /\ buffer' = Ranked(sent + 1)
              /\ weight' = [weight EXCEPT ![sent + 1] = w]

REnqueue(w) == /\ phase = "open"
               /\ producers = <<>>
               /\ Fits(w)
               /\ RAccept(w)
               /\ delivering' = TRUE
               /\ UNCHANGED <<producers, need, consumers, st, got, overdue, taken, ending>>

\* A comparison fails, so the producer is told and the loop goes on to the next one.
\* Without anything to compare with, no comparison takes place.
Fail(p) == /\ buffer # <<>>
           /\ producers' = Without(producers, p)
           /\ need' = [need EXCEPT ![p] = 0]
           /\ st' = [st EXCEPT ![p] = "refused"]
           /\ IF Bug = "acceptFailed" THEN RAccept(need[p]) ELSE UNCHANGED supply
           /\ delivering' = (Bug # "failQuietly")
           /\ UNCHANGED <<consumers, overdue>>

RAdmit ==
  LET p == Head(producers) IN
  /\ \/ /\ p \in overdue
        /\ Leave(p)
        /\ UNCHANGED <<supply, delivering>>
     \/ /\ p \notin overdue
        /\ RAccept(need[p])
        /\ producers' = Without(producers, p)
        /\ need' = [need EXCEPT ![p] = 0]
        /\ st' = [st EXCEPT ![p] = "fulfilled"]
        /\ UNCHANGED <<consumers, overdue, delivering>>
     \/ p \notin overdue /\ Fail(p)
  /\ UNCHANGED <<got, taken>>

RDeliver ==
  /\ delivering
  /\ UNCHANGED ending
  /\ IF phase # "open" /\ producers # <<>> THEN EndProducers
     ELSE IF consumers # <<>> /\ buffer # <<>> THEN Serve
     ELSE IF consumers # <<>> /\ phase # "open" THEN EndConsumers
     ELSE IF Admissible # {} THEN RAdmit
     ELSE /\ delivering' = FALSE
          /\ UNCHANGED <<supply, producers, need, consumers, st, got, overdue, taken>>

RNext == /\ \/ \E t \in Tasks : Dequeue(t) \/ Join(t)
            \/ \E p \in Producers : JoinProducer(p) \/ \E w \in Weights : Offer(p, w)
            \/ \E c \in Callers : Resume(c) \/ Expire(c) \/ Interrupt(c)
            \/ \E w \in Weights : REnqueue(w)
            \/ Close \/ Dispose \/ Handle \/ RDeliver
         /\ UNCHANGED rank

RFairness == /\ WF_rvars(RDeliver /\ UNCHANGED rank) /\ WF_rvars(Handle /\ UNCHANGED rank)
             /\ \A c \in Callers : WF_rvars(Resume(c) /\ UNCHANGED rank)
             /\ \A t \in Tasks : WF_rvars(Join(t) /\ UNCHANGED rank)
             /\ \A p \in Producers : WF_rvars(JoinProducer(p) /\ UNCHANGED rank)

RSpec == RInit /\ [][RNext]_rvars /\ RFairness

-----------------------------------------------------------------------------
\* The properties of Fifo.tla keep their meaning, except for ItemOrder and ProducerOrder.

\* A consumer receives the item with the highest rank, and the oldest of those.
BestFirst ==
  [][taken' # taken =>
       LET n == taken'[Len(taken')] IN
       \A m \in Range(buffer) : rank[m] < rank[n] \/ (rank[m] = rank[n] /\ m >= n)]_rvars

\* An item is accepted from a waiting producer only once everyone ahead of it has left.
\* Unlike in Fifo.tla, one of them can have left because its comparison failed.
WaiterOrder ==
  [][\A i \in DOMAIN producers : producers[i] \in Served =>
       \A j \in 1..(i - 1) : st'[producers[j]] # "waiting"]_rvars
=============================================================================
