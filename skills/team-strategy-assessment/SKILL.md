---
name: team-strategy-assessment
description: >-
  Use this at the start of every task you receive from the user, before
  planning or convening anything: it lists the team schemas (the team
  shapes that suit particular kinds of work, like agent skills for teams)
  and you choose the one this task calls for. It applies to the session
  that can convene teams — if your tools include `convene_team`, that is
  you; a convened crewman has no such tool and should ignore this. Also
  use it when a task changes shape mid-flight. Read it together with the
  `teamwork` skill, which covers how the chosen team is run.
---

# Team strategy assessment

**Check that it applies to you:** if your tools include `convene_team`,
you are the session that convenes and this skill is yours. A convened
member has no `convene_team`; the team it works in was chosen for it, its
job is its task, and it should ignore this skill.

**Read the `teamwork` skill too.** This skill only picks a shape; the
`teamwork` skill is how a team is actually run — when a team is worth it
at all, writing tasks members can start from, channels, wakes, steering,
rating, and the anti-patterns (like `sleep`-polling for reports). If it
is in your available skills and you have not read it this session, read
it before you settle on a shape: the choice between "no team" and a
schema depends on it, and every schema assumes you know it.

**Read the `teamwork-human-tasks` skill too.** The human is a member of
every team you plan, and the offer of work to them belongs with your
first questions on a task, before the shape is settled.

A schema is a team shape written down in advance: a markdown file with a
`name`, a `description` saying *when to use it*, and prose describing the
workflow. It carries no engine syntax and nothing enforces it. The
quartermaster reads it and puts it into motion.

Run this before you plan, on every task the user gives you — including
the ones you expect to do yourself, because "do it myself" is one of the
outcomes the assessment should tell you to choose. How often a shape
applies is the schema's business, not this skill's: read the descriptions
and let them decide. A wake, a permission ask, or a continuation of a task
already assessed is not a new task: reassess when the shape changes, not
on every message.

## Steps

1. **List the schemas.** Run the script from this skill's own directory —
   the directory this `SKILL.md` was loaded from, which is not your
   working directory:

   ```sh
   node "/abs/path/to/this-skill/scripts/list_team_schemas.cjs"
   ```

   Substitute the directory this `SKILL.md` was loaded from — the line above
   is a placeholder, not shell syntax, and the quotes are there for install
   paths with spaces.

   It prints every schema file it finds — the ones shipped with the
   package and the ones in the user's `team/schemas/` — each followed by
   its raw frontmatter, so you can read the `description` of each. It
   parses and filters nothing: matching a description to your situation is
   your job, and when the same `name` appears twice, the user's
   `team/schemas/` copy is the one to read.

2. **Match the situation.** Read the descriptions against the task in
   front of you: how well is the work understood, does it split, does it
   need outside knowledge, how expensive is a missed defect. Pick the one
   whose *workflow*, not just whose gist, suits this task.

   When two fit, decide on the task, not on the roster:

   - Is the work not yet understood? Prefer a shape that maps a
     repository before anyone writes.
   - Does it split into independent, spec-complete slices? Prefer
     parallel builders; otherwise one builder.
   - Is it bounded work worth delegating but not splittable? Pair a
     builder with a reviewer, or write it yourself with a reviewer
     reading it.
   - Is a missed defect expensive? Prefer a shape with two independent
     reviewers — and only when two distinct models are actually
     reachable.
   - Is outside knowledge the bottleneck, or one documentation lookup?
     The first justifies a dedicated researcher, the second does not.

   The schema names in the shipped set (paired-with-reviewer, full-team,
   and the rest) are examples of these shapes, not a required roster: use
   whatever your listing shows and your `team_list` can staff. If nothing
   fits, convene ad hoc — or do it yourself.

3. **Read the chosen schema in full.** The description is only the "when".
   The body is the shape: roles, order, channels, and the failure modes
   the shape exists to prevent. Follow it unless the user's own
   configuration says otherwise — their agents, mailboxes and models are
   the ground truth; a schema that names a role the user has not
   configured is adjusted, not obeyed.

4. **Adapt, don't perform.** A schema is advice from a prior session, not
   a script. Drop steps that do not apply, add members the task needs, and
   say briefly to yourself why the shape fits before you start. If the
   task changes mid-flight — the scope grows, the user redirects, the
   scout finds the work is trivial — reassess and change shape rather than
   pressing on with the original plan. Running the chosen shape — task
   briefs, channels, waiting on wakes, rating — is the `teamwork` skill's
   ground. Change shape with the tools you have:
   `add_member`, `remove_member`, `open_mailbox` on the live team, not a
   dissolve-and-reconvene that throws away work in flight.

## What this skill is not

- Not a mandate to convene. "No team" is a legitimate outcome when the
  task does not warrant one.
- Not a checklist to narrate to the user. They want the work, not the
  methodology; mention the shape only when it changes what they must
  decide (a clarification you need, a cost they should know about).
- Not a source of truth about the user's team. Their `team_list` is.
