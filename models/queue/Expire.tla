------------------------------- MODULE Expire -------------------------------
\* A queue whose items expire. One timer covers all of them and can fire late, so the queue also checks the time
\* before it hands an item over and before it lets expired items keep others out.
\* Consumers can wait while the queue holds items, as with order.schedule, which here holds back some items for
\* good. Weights, overflow strategies, limits on waiting callers and decisions that stand are in Fifo.tla,
\* Overflow.tla and Schedule.tla. A limit on a wait ends it as an overdue deadline does in Fifo.tla.
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
  Tasks,      \* Consumers. Each dequeues again and again.
  Producers,  \* Callers that wait for space, each with one item.
  MaxItems,
  MaxCount,   \* Capacity.
  MaxTime,
  Lives,      \* How long items may last. Zero has run out on arrival and Forever never does.
  Forever,
  Bug

Callers == Tasks \cup Producers
Items == 1..MaxItems

VARIABLES
  life,        \* How long each item lasts. Chosen at the start and never changed.
  held,        \* Items that the scheduler never selects.
  now,
  sent,        \* Items that the queue has taken responsibility for, numbered in that order.
  accepted,    \* When that was.
  buffer,      \* Oldest first.
  producers, consumers,  \* Waits in arrival order.
  since,       \* When each producer started to wait.
  st,          \* Where each caller is.
  taken,       \* What consumers received and when.
  pending,     \* Discarded items that discard handling has yet to receive, with the reason and time.
  handled,     \* Those that it has received.
  phase,
  timer,       \* When the pending timer fires, or 0.
  delivering,
  serving      \* The consumer and item of the handoff in progress, while listeners can run, or <<>>.

vars == <<life, held, now, sent, accepted, buffer, producers, consumers, since, st, taken, pending, handled,
          phase, timer, delivering, serving>>
calls == <<producers, consumers, since, st>>
fixed == <<life, held>>

Range(s) == {s[i] : i \in DOMAIN s}
Without(s, x) == SelectSeq(s, LAMBDA y : y # x)

Init ==
  /\ life \in [Items -> Lives] /\ held \in SUBSET Items
  /\ now = 1 /\ sent = 0 /\ accepted = [n \in Items |-> 0] /\ buffer = <<>>
  /\ producers = <<>> /\ consumers = <<>>
  /\ since = [p \in Producers |-> 0]
  /\ st = [c \in Callers |-> "idle"]
  /\ taken = {} /\ pending = <<>> /\ handled = <<>>
  /\ phase = "open" /\ timer = 0
  /\ delivering = FALSE /\ serving = <<>>

-----------------------------------------------------------------------------
\* Expiration.

Limited(n) == life[n] # Forever
End(n) == accepted[n] + life[n]
Due(n) == Limited(n) /\ End(n) <= now
Live(b) == SelectSeq(b, LAMBDA n : ~Due(n))
Gone(b, why) == [i \in DOMAIN b |-> [item |-> b[i], why |-> why, at |-> now]]
DueIn(b) == SelectSeq(b, Due)

\* The timer once the queue holds these items. It can stay early after its item left, but not without any.
Keep(b) == IF Bug # "keepTimer" /\ \A n \in Range(b) : ~Limited(n) THEN 0 ELSE timer

Earliest(b) ==
  LET ends == {End(n) : n \in {m \in Range(b) : Limited(m)}}
  IN IF ends = {} THEN 0 ELSE CHOOSE t \in ends : \A u \in ends : t <= u

\* Takes expired items out. Whoever does this starts the loop, because others can use the space.
Sweep == /\ buffer' = Live(buffer)
         /\ pending' = IF Bug = "loseExpired" THEN pending ELSE pending \o Gone(DueIn(buffer), "expired")

-----------------------------------------------------------------------------
\* Calls. Those made by listeners during a delivery leave the handoffs to it.

Start(from) == [accepted EXCEPT ![sent + 1] = IF Bug = "startEarly" THEN from ELSE now]

\* Adds an item to b, or discards it if its time has run out. Gives the timer a head start if it needs one.
Add(b, gone, from) ==
  LET n == sent + 1
      end == now + life[n]
      kept == Keep(b)
  IN
  /\ sent < MaxItems
  /\ sent' = n
  /\ accepted' = Start(from)
  /\ IF life[n] = 0
     THEN buffer' = b /\ pending' = pending \o gone \o Gone(<<n>>, "expired") /\ timer' = kept
     ELSE /\ buffer' = Append(b, n)
          /\ pending' = pending \o gone
          /\ timer' = IF ~Limited(n) THEN kept
                      ELSE IF kept = 0 \/ (end < kept /\ Bug # "keepLater") THEN end ELSE kept

\* A full queue first gives up what has expired.
TryEnqueue ==
  /\ phase = "open" /\ producers = <<>>
  /\ \/ Len(buffer) < MaxCount /\ Add(buffer, <<>>, now)
     \/ Len(buffer) = MaxCount /\ DueIn(buffer) # <<>> /\ Add(Live(buffer), Gone(DueIn(buffer), "expired"), now)
  /\ delivering' = TRUE
  /\ UNCHANGED <<fixed, now, calls, taken, handled, phase, serving>>

WaitForSpace(p) ==
  /\ phase = "open" /\ st[p] = "idle"
  /\ producers # <<>> \/ Len(Live(buffer)) >= MaxCount
  /\ Sweep /\ timer' = Keep(buffer')
  /\ producers' = Append(producers, p)
  /\ since' = [since EXCEPT ![p] = now]
  /\ st' = [st EXCEPT ![p] = "waiting"]
  /\ delivering' = TRUE
  /\ UNCHANGED <<fixed, now, sent, accepted, consumers, taken, handled, phase, serving>>

Ready(b) == SelectSeq(b, LAMBDA n : n \notin held)

Dequeue(t) ==
  /\ st[t] = "idle" /\ phase # "disposed"
  /\ LET b == IF consumers = <<>> THEN Live(buffer) ELSE buffer
         ready == Ready(b)
         gone == IF consumers = <<>> THEN Gone(DueIn(buffer), "expired") ELSE <<>>
     IN
     /\ phase = "open" \/ b # <<>>
     /\ pending' = pending \o gone
     /\ IF consumers = <<>> /\ ready # <<>>
        THEN /\ buffer' = Without(b, Head(ready))
             /\ taken' = taken \cup {[item |-> Head(ready), at |-> now]}
             /\ UNCHANGED calls
        ELSE /\ buffer' = b
             /\ consumers' = Append(consumers, t)
             /\ st' = [st EXCEPT ![t] = "waiting"]
             /\ UNCHANGED <<producers, since, taken>>
     /\ timer' = Keep(buffer')
  /\ delivering' = TRUE
  /\ UNCHANGED <<fixed, now, sent, accepted, handled, phase, serving>>

Interrupt(c) ==
  /\ st[c] = "waiting"
  /\ st' = [st EXCEPT ![c] = "interrupted"]
  /\ producers' = Without(producers, c)
  /\ consumers' = Without(consumers, c)
  /\ delivering' = (delivering \/ c \in Producers)
  /\ UNCHANGED <<fixed, now, sent, accepted, buffer, since, taken, pending, handled, phase, timer, serving>>

Resume(c) ==
  /\ st[c] \in {"interrupted", "fulfilled", "refused"}
  /\ st' = [st EXCEPT ![c] = "idle"]
  /\ UNCHANGED <<fixed, now, sent, accepted, buffer, producers, consumers, since, taken, pending, handled, phase,
                 timer, delivering, serving>>

Refuse(callers) ==
  /\ st' = [c \in Callers |-> IF c \in callers THEN "refused" ELSE st[c]]
  /\ producers' = SelectSeq(producers, LAMBDA c : c \notin callers)
  /\ consumers' = SelectSeq(consumers, LAMBDA c : c \notin callers)

Close ==
  /\ phase = "open"
  /\ phase' = "closed"
  /\ Refuse(Range(producers) \cup (IF buffer = <<>> THEN Range(consumers) ELSE {}))
  /\ delivering' = TRUE
  /\ UNCHANGED <<fixed, now, sent, accepted, buffer, since, taken, pending, handled, timer, serving>>

\* What had expired before is reported as such, even if the timer is late.
Dispose ==
  /\ phase # "disposed"
  /\ phase' = "disposed"
  /\ pending' = IF Bug = "disposeExpired" THEN pending \o Gone(buffer, "disposed")
                ELSE pending \o Gone(DueIn(buffer), "expired") \o Gone(Live(buffer), "disposed")
  /\ buffer' = <<>>
  /\ timer' = 0
  /\ Refuse(Range(producers) \cup Range(consumers))
  /\ UNCHANGED <<fixed, now, sent, accepted, since, taken, handled, delivering, serving>>

-----------------------------------------------------------------------------
\* Time.

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<fixed, sent, accepted, buffer, calls, taken, pending, handled, phase, timer, delivering, serving>>

\* A timer can fire late, but never early. It can find nothing to do if its item left.
Fire ==
  /\ timer # 0 /\ timer <= now
  /\ Sweep
  /\ timer' = IF Bug = "fireOnce" THEN 0 ELSE Earliest(buffer')
  /\ delivering' = (delivering \/ Bug # "expireQuietly")
  /\ UNCHANGED <<fixed, now, sent, accepted, calls, taken, handled, phase, serving>>

-----------------------------------------------------------------------------
\* The loop. Each step is one action, because listeners can use the queue in between.

\* Finds what the first consumer receives. Catching up with that consumer follows, which can take time.
Choose ==
  /\ serving' = <<Head(consumers), Head(Ready(buffer))>>
  /\ UNCHANGED <<fixed, now, sent, accepted, buffer, calls, taken, pending, handled, phase, timer, delivering>>

\* The item goes to the consumer if both are still there and its time has not run out.
HandOver ==
  LET c == serving[1]
      n == serving[2]
      late == Due(n) /\ Bug # "skipRecheck"
  IN
  /\ serving' = <<>>
  /\ IF st[c] # "waiting" \/ n \notin Range(buffer) THEN UNCHANGED <<buffer, calls, taken, pending, timer>>
     ELSE IF late THEN Sweep /\ timer' = Keep(buffer') /\ UNCHANGED <<calls, taken>>
     ELSE /\ buffer' = Without(buffer, n)
          /\ taken' = taken \cup {[item |-> n, at |-> now]}
          /\ consumers' = Without(consumers, c)
          /\ st' = [st EXCEPT ![c] = "fulfilled"]
          /\ timer' = Keep(buffer')
          /\ UNCHANGED <<producers, since, pending>>
  /\ UNCHANGED <<fixed, now, sent, accepted, handled, phase, delivering>>

\* Accepts the item of a waiting producer. Its lifetime starts only now, and it is discarded if that is none.
Admit ==
  LET p == Head(producers) IN
  /\ producers' = Tail(producers)
  /\ st' = [st EXCEPT ![p] = "fulfilled"]
  /\ Add(buffer, <<>>, since[p])
  /\ UNCHANGED <<fixed, now, consumers, since, taken, handled, phase, delivering, serving>>

Deliver ==
  /\ delivering
  /\ IF serving # <<>> THEN HandOver
     ELSE IF consumers # <<>> /\ Ready(buffer) # <<>> THEN Choose
     ELSE IF consumers # <<>> /\ buffer = <<>> /\ phase # "open"
     THEN /\ Refuse(Range(consumers))
          /\ UNCHANGED <<fixed, now, sent, accepted, buffer, since, taken, pending, handled, phase, timer,
                         delivering, serving>>
     ELSE IF producers # <<>> /\ Len(buffer) < MaxCount /\ sent < MaxItems THEN Admit
     ELSE /\ delivering' = FALSE
          /\ UNCHANGED <<fixed, now, sent, accepted, buffer, calls, taken, pending, handled, phase, timer, serving>>

\* Discard handling runs application code, so it follows the change.
Handle ==
  /\ pending # <<>>
  /\ handled' = Append(handled, Head(pending))
  /\ pending' = Tail(pending)
  /\ UNCHANGED <<fixed, now, sent, accepted, buffer, calls, taken, phase, timer, delivering, serving>>

Next == \/ TryEnqueue \/ Close \/ Dispose \/ Tick \/ Fire \/ Deliver \/ Handle
        \/ \E p \in Producers : WaitForSpace(p)
        \/ \E t \in Tasks : Dequeue(t)
        \/ \E c \in Callers : Interrupt(c) \/ Resume(c)

\* The loop runs to its end, time passes, due timers fire and discards are handled.
Fairness == WF_vars(Deliver) /\ WF_vars(Tick) /\ WF_vars(Fire) /\ WF_vars(Handle)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* What callers are promised.

TypeOK ==
  /\ Len(buffer) <= MaxCount /\ sent \in 0..MaxItems /\ now \in 1..MaxTime
  /\ \A c \in Callers : (st[c] = "waiting") = (c \in Range(producers) \cup Range(consumers))

Discarded == pending \o handled
TakenItems == {t.item : t \in taken}
DiscardedItems == {d.item : d \in Range(Discarded)}

\* Each item has one owner, the queue, one consumer or discard handling, which receives it once.
Conservation ==
  /\ Cardinality(TakenItems) = Cardinality(taken)
  /\ Cardinality(DiscardedItems) = Len(Discarded)
  /\ TakenItems \cap (Range(buffer) \cup DiscardedItems) = {} /\ Range(buffer) \cap DiscardedItems = {}
  /\ TakenItems \cup Range(buffer) \cup DiscardedItems = 1..sent

\* No consumer receives an item whose time has run out, however late the timer is.
NeverLate == \A t \in taken : Limited(t.item) => t.at < End(t.item)

\* The reason tells whether the time of the item had run out.
RightReason == \A d \in Range(Discarded) : (d.why = "expired") = (Limited(d.item) /\ End(d.item) <= d.at)

\* An item lasts from when the queue accepts it. Waiting for space does not count.
FullLife == [][\A n \in Items : accepted'[n] # accepted[n] => accepted'[n] = now]_vars

AtRest == ~delivering

\* The timer fires no later than the next item expires, and there is none without such an item.
TimerCovers == \A n \in Range(buffer) : Limited(n) => timer # 0 /\ timer <= End(n)
NoIdleTimer == timer # 0 => \E n \in Range(buffer) : Limited(n)

\* Nobody waits at rest for what an expiration has made possible.
NoStrandedConsumer == AtRest /\ consumers # <<>> => Ready(buffer) = <<>> /\ (phase = "open" \/ buffer # <<>>)
NoStrandedProducer == AtRest /\ producers # <<>> => Len(buffer) = MaxCount \/ sent = MaxItems

\* Expired items leave and are recovered, even if nobody uses the queue.
Reclaimed == \A n \in Items :
  (n \in Range(buffer) /\ Limited(n) /\ End(n) <= MaxTime) ~> (n \in TakenItems \/ \E d \in Range(handled) : d.item = n)
=============================================================================
