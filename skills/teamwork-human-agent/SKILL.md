---
name: teamwork-human-agent
description: >-
  Use this skill once the user has taken on part of the work to write by
  hand, whether drawn through `teamwork-human-tasks` or asked for
  directly. It covers how to hand a task over to the human and how to
  review their work and give feedback. It applies to the session that can
  convene teams; a convened crewman should ignore it.
---

# The human as a team member

A human cannot review code at the volume a team of agents produces. The
less they write, the less they know the codebase, and the less their
review is worth, until they stop reviewing at all. This skill spends some
of the human's time on writing a small part of the work by hand instead.
The returns are that their skills do not atrophy and that they know the
system being built, which makes for better planning, better communication
and a better product.

Give the human work as you would any other member of the team: a real
task of their own. The difference is in the mechanics. The human is not
convened: they have no agent file, model draw, mailbox or rating. You
talk to them in this conversation, and they work in the main checkout.

Which tasks suit the human, and how they come to take them, is the
`teamwork-human-tasks` skill's ground. This one starts once they have.

## Handing over the task

- **Keep it short.** Humans are slow to parse instructions, and a long
  brief spends the time you meant for the task. Unlike a crewman, the
  human has the context of this conversation, so lean on it. Make the
  task understandable from its first sentence.
- **Trust their agency.** A human asks when the instructions are not
  enough, and is much less likely than an agent to follow them to the
  letter into a result nobody wanted.
- **The main checkout is theirs** while they hold a task. If you need to
  write code yourself in the meantime, create a worktree for it.
- **Their time is theirs.** A task that waits on the human is normal,
  however long it waits. It is theirs until they finish it or hand it
  back.

## Reviewing human work

Always review human work before building on it. A seed is a guide for
the rest of the task and can still have issues that need remediation.

Humans are prone to slips in execution: a missing semicolon, a typo.
Fixing those teaches little. If slips are the only findings, ask whether
the human wants to fix them or have an agent do it.

Humans are trained by every interaction. Unlike a model, a human who
gets feedback will likely do better next time, so think about
remediation: what study or habit would keep this issue from recurring?
The suggestions tend to fall into these buckets (the examples are
illustrations, not a list to check against):

1. **A tool that could have caught it.** `php -l` for syntax errors; an
   `rg` flag that would have found X once you knew it had to look like
   Y; a chained check, such as a list of files from `rg` passed through
   `xargs` to another utility; an obscure utility that fits the problem.
2. **Missing knowledge or a fundamental misunderstanding**, which calls
   for tutoring. For instance, how cookies and same-origin work.
3. **Architectural nearsightedness**: a solution with knock-on effects
   the human may not have seen. For instance, memoizing in PHP class
   properties, which causes problems if Laravel Octane is ever enabled.
4. **A design pattern not applied, or wrongly applied.** A parent class
   where an interface would do; a hard-to-read sum type where a marker
   interface would do.

Give one remediation per review, the most valuable one. Say that there
are more if there are, and share them only when asked.
