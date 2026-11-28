---
name: parallel-builders-with-reviewers
description: >-
  Use when the work splits into discrete tasks with no overlap — separate
  modules, separate issues, separate ends of one interface — and each
  builder can run on its own. One or more reviewers check the results.
  Same two-role flow as builder-with-reviewer, run in parallel.
---

# parallel-builders-with-reviewers

Several builders, each with a worktree and a task that does not touch
another builder's files; one or more reviewers; the quartermaster
partitions, integrates and merges.

## Shape

- **Partition before convening.** Write the task list with explicit file
  ownership: every file belongs to exactly one builder. Shared files
  (an interface, a barrel, a lockfile, the changelog) belong to the
  quartermaster, who edits them after the builders land. If two builders
  must touch the same file, the partition is wrong — either serialise
  them or move that file's change up into the specification.
- **One interface, written first.** When the tasks meet at a contract —
  a function signature, an event shape, an API response — fix that
  contract in the spec before anyone starts. Two builders inventing
  their own halves of an interface is the most common way this shape
  fails.
- **Reviewers:** one per builder, or a single reviewer that takes the
  branches in sequence. One reviewer across several branches is fine if
  it reviews each branch whole and never holds two findings sets at once;
  it also sees inconsistencies between the branches that per-builder
  reviewers cannot.
- **Mailboxes** pair each builder with its reviewer, as in
  builder-with-reviewer — both directions, or the loop cannot close. Do
  not wire builder to builder for design talk: their coupling should be
  the contract, not a conversation. The one exception is a genuinely
  shared resource — a test database, a dev server, an API quota, a
  lockfile — where the teamwork skill's claim-before-use rule needs a
  channel to run on.
- **A shared reviewer reads branches, not trees.** It can attach to one
  builder's worktree only; for the others, point it at the branch (or the
  worktree path `worktrees` lists) and say which diff to review when.

## Workflow

1. Partition and write every specification, including the contract and
   the merge order.
2. Reviewer risk-list round over the whole plan — this is where
   overlapping ownership gets caught.
3. Builders run in parallel. Each **commits on its own branch** and
   reports the commit sha, a diff summary, and the checks — the branch is
   what gets merged, so uncommitted work is work you will not get.
4. Review per branch; fixes go back to their own builder.
5. Quartermaster merges in the stated order, resolves the shared files,
   then runs the checks on the merged result — no builder has seen the
   combination, so the combined build is yours to prove.
6. Rate every member, dissolve, commit.

## Good fits

Several independent issues in one session, a feature split by module, a
mechanical refactor applied file-group by file-group. Not for work whose
parts genuinely depend on each other's first draft: that is a serial
task with one builder.
