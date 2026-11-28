---
name: builder-with-reviewer
description: >-
  Use for a fully-specified piece of implementation work of moderate
  complexity: one builder writes it in its own worktree, one reviewer
  checks it, and the quartermaster only sanity-checks the result and
  merges. The basic two-agent flow.
---

# builder-with-reviewer

One builder implements; one reviewer reviews; the quartermaster writes
the specification, stays out of the middle, and sanity-checks the result
before merging.

## Shape

- The **builder** gets `edit`/`write` and its own worktree and branch.
- The **reviewer** is read-only and reads the builder's tree by attaching
  to it — `worktree: "attach"`, `attachTo: <builder>`; see *Working trees*
  in the teamwork skill for the exact mechanism.
- **Wire the pair both ways.** A template is a preamble, not a direction:
  the wiring decides sender and recipient, and one suitable template can
  back both directions. The template names are the user's — take them from
  `team_list`, and read each one's description rather than its name. One
  direction carries the reviewer asking why a change was made and what
  motivated it; the other carries the builder asking for clarification or
  arguing against a finding. Most of
  what would otherwise arrive as an unrefined report to you gets settled
  between them first, and the reviewer's report is sharper for it. The
  reviewer stays authoritative; the builder's reply is a question, not a
  veto. Crewmates still file milestone and final reports — the channel
  carries the questions, not the whole relationship.

## Workflow

1. **Write the specification** — files in scope, the behaviour wanted,
   the checks that must pass, and what is explicitly out of scope. A
   builder that has to guess is a reviewer's problem later.
2. **Risk list** from the reviewer against the specification, before the
   builder starts. The reviewer names the conditions under which the
   spec itself would produce a bad change.
3. **Build.** The builder works alone in its worktree, runs the checks,
   **commits on its own branch**, and sends you a short report: the
   commit sha, what changed, what proved it, and anything it had to
   interpret. The branch is what you merge: dissolution leaves the
   worktree and its uncommitted files behind, but a merge of the branch
   omits them, so uncommitted work is work you will not get.
4. **Review.** The reviewer reads the diff, may question the builder on
   the channel, reports findings by severity with a READY / NOT READY.
   The builder fixes, commits, and replies on the channel; you arbitrate
   only what they cannot settle.
5. **Verify.** The reviewer's verification round is on the builder's
   fixes, not a fresh review of the same diff.
6. **Sanity-check and merge.** Read the diff yourself, run the checks,
   rate both members, dissolve, then commit and merge on the stated
   order.

## Good fits

A well-understood feature or bug fix spanning several files, where the
work divides cleanly into "write it" and "check it". Not for
exploratory work — a builder cannot be specified before the code is
understood; use a scout first, or the full team.
