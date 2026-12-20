--------------------------- MODULE SummaryDispatch ---------------------------
EXTENDS Naturals

\* One summary target. Regranting capture cannot restore its old revision.
VARIABLES lease, binding, checked, history, phase, sends, outstanding, violation

Processes == {1, 2, 3}
Checkout(p) == IF p = 3 THEN "other" ELSE "main"
Allowed(p) == binding = "none" \/ binding = Checkout(p)

Init ==
    /\ binding = "none"
    /\ checked = {}
    /\ lease = 0
    /\ history = "original"
    /\ phase = "pending"
    /\ sends = 0
    /\ outstanding = 0
    /\ violation = "none"

Current == history = "original"
Active == lease # 0

\* verifyHistory precedes lease acquisition. Processes 1 and 2 share the
\* store. Process 3 supplies a different checkout. Recovery precedes work.
Recover ==
    CASE phase = "claimed" -> "pending"
      [] phase \in {"reserved", "admitted"} -> "uncertain"
      [] OTHER -> phase

Preflight(p) ==
    /\ Allowed(p)
    /\ p \notin checked
    /\ checked' = checked \cup {p}
    /\ UNCHANGED <<lease, binding, history, phase, sends, outstanding, violation>>

Acquire(p) ==
    /\ ~Active
    /\ p \in checked
    /\ Allowed(p)
    /\ binding' = IF binding = "none" THEN Checkout(p) ELSE binding
    /\ checked' = checked \ {p}
    /\ lease' = p
    /\ phase' = Recover
    /\ UNCHANGED <<history, sends, outstanding, violation>>

Crash ==
    /\ Active
    /\ lease' = 0
    /\ UNCHANGED <<binding, checked, history, phase, sends, outstanding, violation>>

ChangeHistory ==
    /\ history' \in IF Current THEN {"revoked", "redacted", "erased"}
                    ELSE IF history = "revoked" THEN {"regranted", "erased"}
                    ELSE {"erased"}
    /\ UNCHANGED <<binding, checked, lease, phase, sends, outstanding, violation>>

Move(before, after) ==
    /\ Active
    /\ phase = before
    /\ phase' = after
    /\ UNCHANGED <<binding, checked, lease, history, sends, outstanding, violation>>

\* queue.dispatch has committed a reservation. The second current check in
\* convergeOnce is the admission point, before the transport owns the request.
Admit ==
    /\ Active
    /\ phase = "reserved"
    /\ Current
    /\ sends < 2
    /\ sends' = sends + 1
    /\ phase' = "admitted"
    /\ violation' = IF Current THEN violation ELSE "stale dispatch"
    /\ outstanding' = outstanding + 1
    /\ UNCHANGED <<binding, checked, lease, history>>

\* The history commit and queue settlement are separate. After a crash the
\* exact existing publication is recognized without a second generation.
Publish ==
    /\ Active
    /\ phase = "saved"
    /\ Current
    /\ phase' = "published"
    /\ violation' = IF Current THEN violation ELSE "stale publication"
    /\ UNCHANGED <<binding, checked, lease, history, sends, outstanding>>

Acknowledge ==
    /\ Active
    /\ phase = "uncertain"
    /\ outstanding' = 0
    /\ phase' = "pending"
    /\ UNCHANGED <<binding, checked, lease, history, sends, violation>>

Next ==
    \/ \E p \in Processes : Preflight(p) \/ Acquire(p)
    \/ Crash
    \/ ChangeHistory
    \/ Move("pending", "claimed")
    \/ Current /\ Move("claimed", "reserved")
    \/ Admit
    \/ Move("admitted", "saved")
    \/ Publish
    \/ Move("published", "done")
    \/ ~Current /\ phase \in {"pending", "claimed", "reserved", "saved"}
                /\ Move(phase, "discarded")
    \/ Acknowledge

LocalOwner == ~Active \/ Checkout(lease) = binding
CurrentEvidence == violation = "none"
NoUnacknowledgedReplay == outstanding <= 1
=============================================================================
