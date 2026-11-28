---
name: full-team
description: >-
  Use when the task arrives before the codebase is understood: the scout
  explores first while the quartermaster asks the user the questions it
  can already sharpen, and a reviewer plus a builder follow the map. The
  default shape for an unfamiliar repository or an unfamiliar area of a
  familiar one.
---

# full-team

Scout first, always. The quartermaster does not explore the codebase to
understand the task — that is the scout's job, and doing it yourself
floods your context with file debris you will not need again.

## Order

1. **Scout.** Turn the user's task into research questions — where does
   the relevant code live, what already exists, what does the repo's own
   convention say, what would break — and hand them to the scout. One
   scout, one round, a report that answers the questions and names the
   files. **Only the scout's questions gate the scout:** convene it alone,
   or convene the rest *armed* (no task) so nothing else costs tokens until
   it reports. Do not poll for the report — the wake brings it, and a
   quartermaster that waits is a quartermaster not thinking.
2. **Ask the user.** While the scout digs, ask the *design* questions you
   already hold — rounding mode, backwards compatibility, which of two
   plausible behaviours — as the teamwork skill's exploration example
   does. Ask the *clarifications* the map makes specific once it reports:
   the ambiguity the report exposed, not one you could have guessed at.
   What you do not do is ask nothing while you wait, or guess a scope
   question before the map arrives.
3. **Reviewer risk assessment**, once the scope is settled: what could
   go wrong with the change, given what the scout found and what the user
   confirmed.
4. **Builder(s)**, with specifications written from the report and the
   clarification — not from your own reading of the code.
5. **Review the diff**; the reviewer that risk-assessed verifies the
   fixes. The builder commits on its branch and reports the sha — the
   branch is what gets merged. Watch builder and reviewer on the pair
   mailboxes so their questions settle between them.
6. **Sanity-check, rate, dissolve, merge.**

## Shape

- Scout: read-only, cheap, broad tools (`read`, `grep`, `find`, `ls`,
  `bash`) — it may run tests and type checks to answer questions, but it
  changes nothing.
- Builder(s): `edit`/`write`, own worktree.
- Reviewer: read-only.
- Mailboxes are worth wiring whenever there is more than one member:
  builder and reviewer free the quartermaster from relay traffic, and a
  scout that can answer a builder's follow-up question saves a whole
  round.

## Good fits

A task in an unfamiliar repository; a task whose relevant area you have
never touched; anything where the user's phrasing assumes context you do
not have. The scout is also the cheapest way to find out that a task is
trivial, in which case dissolve and do it yourself.
