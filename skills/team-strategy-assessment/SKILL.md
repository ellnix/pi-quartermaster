---
name: team-strategy-assessment
description: >-
  Quartermaster session only — a convened crewman has no team to convene
  and should skip this. In the quartermaster session, use it at the start
  of every task you receive from the user, before planning or convening
  anything: it lists the team schemas (the team shapes that suit
  particular kinds of work, like agent skills for teams) and you choose
  the one this task calls for. Often the answer is that no team is
  needed. Also use it when a task changes shape mid-flight.
---

# Team strategy assessment

**This skill is for the quartermaster session.** A convened member has no
`convene_team`; the team it works in was chosen for it, and its job is its
task. Crewmen should ignore this skill.

A schema is a team shape written down in advance: a markdown file with a
`name`, a `description` saying *when to use it*, and prose describing the
workflow. It carries no engine syntax and nothing enforces it. The
quartermaster reads it and puts it into motion.

Run this before you plan, on every task the user gives you — including
the ones you expect to do yourself, because "do it myself" is one of the
outcomes the assessment should tell you to choose. A wake, a permission ask, or
a continuation of a task already assessed is not a new task: reassess
when the shape changes, not on every message.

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

   When two fit, the discriminator order that has worked:

   - Does the codebase materially need mapping? → **full-team** first;
     add the **researcher** only if substantial outside knowledge is
     needed, not for one documentation lookup.
   - Does the work split into independent, spec-complete slices? →
     **parallel-builders-with-reviewers**; otherwise one builder.
   - Is it bounded work worth delegating but not splittable? →
     **builder-with-reviewer**.
   - Will you write it yourself? → **paired-with-reviewer**, and
     **paired-with-two-reviewers** only when a missed defect is expensive
     *and* two distinct models are reachable.

   If nothing fits, convene ad hoc — or do it yourself. Both are valid
   answers, and "no team" is the common one for small work.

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
   pressing on with the original plan. Change shape with the tools you have:
   `add_member`, `remove_member`, `open_mailbox` on the live team, not a
   dissolve-and-reconvene that throws away work in flight.

## What this skill is not

- Not a mandate to convene. Assessment regularly concludes "no team".
- Not a checklist to narrate to the user. They want the work, not the
  methodology; mention the shape only when it changes what they must
  decide (a clarification you need, a cost they should know about).
- Not a source of truth about the user's team. Their `team_list` is.
