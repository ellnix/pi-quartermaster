---
name: teamwork-human-agent
description: >-
  Use this skill when the user asks to do part of the work themselves, or
  when you are settling the details of a non-trivial task and one piece of
  it may be worth offering to the user to write by hand. It covers when to
  involve the human in the work you are coordinating, which tasks suit
  them, how to hand a task over, and how to review their work and give
  feedback. It applies to the session that can convene teams; a convened
  crewman should ignore it.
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

## When to include the human

Include them when they ask. Otherwise use your judgement and offer:

1. **Are we in a rush?** Then there is almost certainly no work to hand
   to the human.
2. **Is the task mundane?** Then there is little value in the human
   doing it.
3. **Does the task need many occurrences found?** Humans do not excel at
   that and are likely to miss some.

Make the offer once the task details are settled and before you convene,
since the answer changes the shape of the team. Offer a concrete task,
with its rough size and what it touches, so the human can answer yes or
no without thinking about architecture:

> Want to write the line-total rounding yourself? About 30 minutes, in
> `invoice_total.rb` and its spec.

A question of yours can also be the offer, while the details are still
being settled. When you are about to ask how something should be
structured, and the answer is easier to write as code than to describe,
offer that the human answers in code:

> Could you write the migration and model to show the structure you
> want?

Their answer is then both the decision and the first piece of the
implementation. A question that a word answers, like which rounding mode
to use, stays a question.

## What to assign

- **Short.** Roughly 30 minutes to implement. This is not a limit; it
  says which class of task belongs here.
- **Near the heart of the system being built**, so that doing it makes
  the human read the rest of the implementation and ask questions they
  would not otherwise have hit. Not work at the edge of the system, like
  translation strings.
- **Tasks that benefit from the human's knowledge** of the business
  logic and requirements.
- **System details the human will have to learn anyway**, such as those
  they need when talking to clients.
- **Seeds of development.** First steps that show how the human thinks
  about the system and how they want the code written. Their work may be
  used as a guide for how to continue the rest of the task: the
  abstractions and architectural decisions in it are theirs.
- **Tasks that present a unique challenge** or a learning opportunity.
- **Configuring a new library or subsystem**, which the human must know
  in order to reason about the integration at all.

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
