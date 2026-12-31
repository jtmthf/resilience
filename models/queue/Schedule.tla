------------------------------ MODULE Schedule ------------------------------
\* A queue whose order is a custom scheduling strategy. For each delivery the strategy selects a buffered item,
\* asks to be woken at a later instant or waits for a change.
\* The strategy here selects the oldest item that is ready. Each item becomes ready at a given instant, or only
\* once the queue is closed. The strategy can fail at any decision, which covers those that throw, choose an
\* item that is not buffered or ask for a wake-up that is not in the future.
\* Limits on waiting callers, weights, overdue deadlines and discard handling are the same as in Fifo.tla and
\* left out. Evictions change the buffer as an enqueue does.
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
  Tasks,      \* Consumers. Each dequeues again and again.
  Producers,  \* Callers that wait for space, each with one item.
  MaxItems,
  MaxCount,   \* Capacity.
  MaxTime,
  Bug

Callers == Tasks \cup Producers
Items == 1..MaxItems
Never == MaxTime + 1
None == [kind |-> "none"]
Wait == [kind |-> "wait"]
Select(n) == [kind |-> "select", item |-> n]
Wake(t) == [kind |-> "wake", at |-> t]

VARIABLES
  ready,       \* When each item becomes ready. Chosen at the start and never changed.
  now,
  sent,        \* Items that the queue has accepted, numbered in that order.
  buffer,      \* Oldest first.
  producers, consumers,  \* Waits in arrival order.
  st,          \* Where each caller is.
  taken,       \* What consumers received, in order, and when that was decided.
  dropped,     \* Items that disposal discarded.
  phase,
  failed,      \* Whether the strategy failed when no call could be told.
  decision,    \* The latest one, unless the queue changed since.
  timer,       \* When the pending timer fires, or 0.
  delivering,
  serving      \* The consumer and item of the handoff in progress, while listeners can run, or <<>>.

vars == <<ready, now, sent, buffer, producers, consumers, st, taken, dropped, phase, failed,
          decision, timer, delivering, serving>>
calls == <<producers, consumers, st>>
fixed == <<ready, now, phase, failed>>

Range(s) == {s[i] : i \in DOMAIN s}
Without(s, x) == SelectSeq(s, LAMBDA y : y # x)

Init ==
  /\ ready \in [Items -> 1..Never]
  /\ now = 1 /\ sent = 0 /\ buffer = <<>>
  /\ producers = <<>> /\ consumers = <<>>
  /\ st = [c \in Callers |-> "idle"]
  /\ taken = <<>> /\ dropped = {}
  /\ phase = "open" /\ failed = FALSE
  /\ decision = None /\ timer = 0
  /\ delivering = FALSE /\ serving = <<>>

-----------------------------------------------------------------------------
\* The strategy.

IsReady(n, t, p) == ready[n] <= t \/ (ready[n] = Never /\ p # "open")

Choice(b, t, p) ==
  LET able == {i \in DOMAIN b : IsReady(b[i], t, p)}
      later == {ready[b[i]] : i \in DOMAIN b} \ {Never}
  IN IF able # {} THEN Select(b[CHOOSE i \in able : \A j \in able : i <= j])
     ELSE IF later # {} THEN Wake(CHOOSE t1 \in later : \A t2 \in later : t1 <= t2)
     ELSE Wait

\* The queue changed, so the decision is void and so is its wake-up.
Forget == decision' = None /\ timer' = 0

\* When the timer of a decision fires, or 0. A call starts it as part of its own decision, so failing to
\* start it is a failure of that call.
TimerOf(choice) == IF choice.kind = "wake" /\ Bug # "skipTimer" THEN choice.at ELSE 0

-----------------------------------------------------------------------------
\* Calls. Those made by listeners during a delivery leave the handoffs to it.

Usable == phase = "open" /\ ~failed

\* An item for a waiting consumer needs a decision, which its enqueue makes before it changes anything.
\* If that fails, only the enqueue does, and the queue keeps its decision and wake-up.
Accept ==
  /\ sent < MaxItems
  /\ sent' = sent + 1
  /\ buffer' = Append(buffer, sent + 1)
  /\ decision' = IF Bug = "keepDecision" /\ decision # None THEN decision
                 ELSE IF consumers = <<>> THEN None ELSE Choice(buffer', now, phase)
  /\ timer' = TimerOf(decision')

TryEnqueue ==
  /\ Usable /\ producers = <<>> /\ Len(buffer) < MaxCount
  /\ Accept
  /\ delivering' = TRUE
  /\ UNCHANGED <<fixed, calls, taken, dropped, serving>>

\* The strategy fails for the item of an enqueue. Its caller is told and nothing else happens.
FailEnqueue == Bug = "failOthers" /\ Usable /\ consumers # <<>> /\ sent < MaxItems
               /\ failed' = TRUE /\ delivering' = TRUE
               /\ UNCHANGED <<ready, now, sent, buffer, calls, taken, dropped, phase, decision, timer, serving>>

WaitForSpace(p) ==
  /\ Usable /\ st[p] = "idle"
  /\ producers # <<>> \/ Len(buffer) >= MaxCount
  /\ producers' = Append(producers, p)
  /\ st' = [st EXCEPT ![p] = "waiting"]
  /\ delivering' = TRUE
  /\ UNCHANGED <<fixed, sent, buffer, consumers, taken, dropped, decision, timer, serving>>

\* A dequeue with nobody ahead of it decides afresh. If that fails, only the dequeue does.
Dequeue(t) ==
  /\ st[t] = "idle" /\ ~failed /\ phase # "disposed"
  /\ phase = "open" \/ buffer # <<>>
  /\ LET choice == IF consumers = <<>> /\ buffer # <<>> THEN Choice(buffer, now, phase) ELSE decision IN
     IF consumers = <<>> /\ choice.kind = "select"
     THEN /\ buffer' = Without(buffer, choice.item)
          /\ taken' = Append(taken, [item |-> choice.item, at |-> now, closed |-> phase # "open"])
          /\ Forget
          /\ delivering' = TRUE
          /\ UNCHANGED <<calls, serving>>
     ELSE /\ consumers' = Append(consumers, t)
          /\ st' = [st EXCEPT ![t] = "waiting"]
          /\ decision' = choice
          /\ timer' = IF consumers = <<>> THEN TimerOf(choice) ELSE timer
          /\ delivering' = TRUE
          /\ UNCHANGED <<buffer, producers, taken, serving>>
  /\ UNCHANGED <<fixed, sent, dropped>>

\* The last consumer to leave takes the decision and its wake-up along.
Interrupt(c) ==
  /\ st[c] = "waiting"
  /\ st' = [st EXCEPT ![c] = "interrupted"]
  /\ producers' = Without(producers, c)
  /\ consumers' = Without(consumers, c)
  /\ IF consumers' = <<>> /\ Bug # "keepTimer" THEN Forget ELSE UNCHANGED <<decision, timer>>
  /\ delivering' = (delivering \/ c \in Producers)
  /\ UNCHANGED <<fixed, sent, buffer, taken, dropped, serving>>

Resume(c) ==
  /\ st[c] \in {"interrupted", "fulfilled", "refused", "failed"}
  /\ st' = [st EXCEPT ![c] = "idle"]
  /\ UNCHANGED <<fixed, sent, buffer, producers, consumers, taken, dropped, decision, timer, delivering, serving>>

End(callers, how) ==
  /\ st' = [c \in Callers |-> IF c \in callers THEN how ELSE st[c]]
  /\ producers' = SelectSeq(producers, LAMBDA c : c \notin callers)
  /\ consumers' = SelectSeq(consumers, LAMBDA c : c \notin callers)

\* Closing is a change that the strategy can react to.
Close ==
  /\ phase = "open"
  /\ phase' = "closed"
  /\ End(Range(producers) \cup (IF buffer = <<>> THEN Range(consumers) ELSE {}), "refused")
  /\ IF Bug = "closeQuietly" THEN UNCHANGED <<decision, timer>> ELSE Forget
  /\ delivering' = TRUE
  /\ UNCHANGED <<ready, now, failed, sent, buffer, taken, dropped, serving>>

Dispose ==
  /\ phase # "disposed"
  /\ phase' = "disposed"
  /\ dropped' = Range(buffer)
  /\ buffer' = <<>>
  /\ End(Range(producers) \cup Range(consumers), "refused")
  /\ Forget
  /\ UNCHANGED <<ready, now, failed, sent, taken, delivering, serving>>

-----------------------------------------------------------------------------
\* Time.

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<ready, phase, failed, sent, buffer, calls, taken, dropped, decision, timer, delivering, serving>>

\* A timer can fire late, but never early.
Fire ==
  /\ timer # 0 /\ timer <= now
  /\ Forget
  /\ delivering' = TRUE
  /\ UNCHANGED <<fixed, sent, buffer, calls, taken, dropped, serving>>

-----------------------------------------------------------------------------
\* The loop. Each step is one action, because listeners can use the queue in between.

\* No call can be told that the strategy failed. Everyone who waits is, and the queue keeps its items.
Fail ==
  /\ failed' = TRUE
  /\ IF Bug = "failQuietly" THEN UNCHANGED calls
     ELSE End(Range(producers) \cup Range(consumers), "failed")
  /\ buffer' = IF Bug = "failLossy" THEN <<>> ELSE buffer
  /\ Forget
  /\ UNCHANGED <<ready, now, phase, sent, taken, dropped, delivering, serving>>

\* Finds what the first consumer receives, or arms the timer. Catching up with that consumer follows.
Decide ==
  LET choice == IF decision = None THEN Choice(buffer, now, phase) ELSE decision IN
  /\ decision' = choice
  /\ IF choice.kind = "select"
     THEN serving' = <<Head(consumers), choice.item>> /\ UNCHANGED timer
     ELSE timer' = TimerOf(choice) /\ UNCHANGED serving
  /\ UNCHANGED <<fixed, sent, buffer, calls, taken, dropped, delivering>>

\* The item goes to the consumer if both are still there.
HandOver ==
  LET c == serving[1]
      n == IF Bug = "takeOldest" /\ buffer # <<>> THEN Head(buffer) ELSE serving[2]
      held == n \in Range(buffer) \/ Bug = "assumeHeld"
  IN
  /\ serving' = <<>>
  /\ IF st[c] = "waiting" /\ held
     THEN /\ buffer' = Without(buffer, n)
          /\ taken' = Append(taken, [item |-> n, at |-> now, closed |-> phase # "open"])
          /\ consumers' = Without(consumers, c)
          /\ st' = [st EXCEPT ![c] = "fulfilled"]
          /\ Forget
     ELSE UNCHANGED <<buffer, taken, consumers, st, decision, timer>>
  /\ UNCHANGED <<fixed, sent, producers, dropped, delivering>>

\* Accepts the item of a waiting producer, or tells it that the strategy failed for that item.
Admit ==
  LET p == Head(producers) IN
  /\ producers' = Tail(producers)
  /\ \/ Accept /\ st' = [st EXCEPT ![p] = "fulfilled"]
     \/ st' = [st EXCEPT ![p] = "failed"] /\ UNCHANGED <<sent, buffer, decision, timer>>
  /\ UNCHANGED <<fixed, consumers, taken, dropped, delivering, serving>>

\* Every item is held back.
Settled == decision.kind \in {"wait", "wake"}

Deliver ==
  /\ delivering
  /\ IF serving # <<>> THEN HandOver
     ELSE IF consumers # <<>> /\ buffer # <<>> /\ ~Settled THEN Decide \/ (decision = None /\ Fail)
     ELSE IF consumers # <<>> /\ buffer = <<>> /\ phase # "open"
     THEN /\ End(Range(consumers), "refused")
          /\ UNCHANGED <<fixed, sent, buffer, taken, dropped, decision, timer, delivering, serving>>
     ELSE IF producers # <<>> /\ Len(buffer) < MaxCount THEN Admit
     ELSE /\ delivering' = FALSE
          /\ UNCHANGED <<fixed, sent, buffer, calls, taken, dropped, decision, timer, serving>>

Next == \/ TryEnqueue \/ FailEnqueue \/ Close \/ Dispose \/ Tick \/ Fire \/ Deliver
        \/ \E p \in Producers : WaitForSpace(p)
        \/ \E t \in Tasks : Dequeue(t)
        \/ \E c \in Callers : Interrupt(c) \/ Resume(c)

\* The loop runs to its end, time passes and due timers fire.
Fairness == WF_vars(Deliver) /\ WF_vars(Tick) /\ WF_vars(Fire)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* What callers are promised.

TypeOK ==
  /\ Len(buffer) <= MaxCount /\ sent \in 0..MaxItems /\ now \in 1..MaxTime
  /\ \A c \in Callers : (st[c] = "waiting") = (c \in Range(producers) \cup Range(consumers))
  /\ decision.kind \in {"none", "wait", "select", "wake"} /\ timer \in 0..MaxTime

TakenItems == {taken[i].item : i \in DOMAIN taken}

\* Each accepted item has one owner: the queue, one consumer or discard handling.
Conservation ==
  /\ Cardinality(TakenItems) = Len(taken)
  /\ TakenItems \cap Range(buffer) = {}
  /\ dropped \cap (TakenItems \cup Range(buffer)) = {}
  /\ TakenItems \cup Range(buffer) \cup dropped = 1..sent

\* Nobody receives an item before the strategy could select it.
NeverEarly == \A i \in DOMAIN taken : LET t == taken[i] IN
                ready[t.item] <= t.at \/ (ready[t.item] = Never /\ t.closed)

AtRest == ~delivering

\* At rest, a ready item and a waiting consumer mean that a timer is due, and one that will be ready has a timer.
NoStrandedConsumer ==
  AtRest /\ consumers # <<>> /\ buffer # <<>> =>
    /\ (\E n \in Range(buffer) : IsReady(n, now, phase)) => timer # 0 /\ timer <= now
    /\ \A n \in Range(buffer) : ready[n] # Never => timer # 0 /\ timer <= ready[n]

\* A producer waits only for space.
NoStrandedProducer == AtRest /\ producers # <<>> => Len(buffer) = MaxCount

\* A queue that nobody waits on leaves no timer behind.
NoIdleTimer == AtRest /\ timer # 0 => consumers # <<>> /\ buffer # <<>>

\* Once the strategy has failed, nobody is left waiting, and the queue loses nothing until it is disposed.
FailureEndsWaits == failed /\ AtRest => producers = <<>> /\ consumers = <<>>
FailureKeepsItems == [][failed' # failed => buffer' = buffer /\ taken' = taken /\ dropped' = dropped]_vars

\* The strategy fails for good only at a decision that no call asked for: after a handoff, a wake-up or closure.
\* A call that adds an item for a waiting consumer makes the decision itself.
OnlyAutonomous == [][failed' # failed => decision = None /\ serving = <<>>]_vars

\* A consumer does not wait forever for an item that becomes ready at a known instant.
Waiting(t) == st[t] = "waiting" /\ \E n \in Range(buffer) : ready[n] # Never
Progress == \A t \in Tasks : Waiting(t) ~> ~Waiting(t)
=============================================================================
