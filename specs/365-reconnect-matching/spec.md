# Spec 365 — Reconnect matching across Meta apps

## Bug
Reconnecting a Facebook account through a different Meta app (BYOC vs
global bridge) returns a different app-scoped user id for the same
person. The callback upserts by (workspace, platform,
external_account_id), so a duplicate social_accounts row is created
and the existing destinations stay on the dead token (Salman Khan /
Nova Home, 2026-12-28: original expired with 7 error destinations,
duplicate active with 0).

## Matching rule
Facebook Page ids are stable across apps (unlike app-scoped user
ids); destination rows store them as external_destination_id and the
page-token refresh already relies on that. Before saving, discover
the connecting account's pages (/me/accounts). Candidate accounts =
distinct accounts in the workspace owning destinations (any section:
Schedule/ADU/Auto Repost copies all live in destinations) whose
external_destination_id is in the discovered set.

Match (refresh the existing row, adopt the new app-scoped id, no
duplicate) only when identity is proven:
- the expected account (reconnect card / magic link expected id) is
  among the candidates, or
- exactly one candidate exists and its display name equals the
  connecting profile name (normalised).

Ambiguity fails safe: multiple candidates without the expected
account among them, a name mismatch, or an exact-id shell that owns
destinations of its own => no merge, loud log, today's behaviour.
Name/picture alone never matches. Page discovery failure => no
merge, loud log, today's behaviour.

If an exact-id duplicate shell (no destinations) already exists, it
is deleted and the matched row adopts the new id; if that delete is
refused, the matched row is still refreshed (destinations work) and
the failure is logged loud.

## Preserved rules
- Disconnected page copies stay disconnected (refresh skips them,
  paused marker excepted) — owner decision 2026-12-11 unchanged.
  Error destinations reactivate on fresh token, as today.
- Same-id reconnect, genuinely new account, scope gate, BYOC and
  bridge paths: one shared callback, both DB client shapes.
- Frontend unchanged. A matched reconnect no longer reports a
  reconnect mismatch.

## Tests
Changed app-scoped id + page overlap => existing account refreshed,
no duplicate, destinations tokened; genuinely new account => new
row; ambiguous overlap => no wrong merge; same-id unchanged;
negative control: without discovered page ids the duplicate is
created (old behaviour).
