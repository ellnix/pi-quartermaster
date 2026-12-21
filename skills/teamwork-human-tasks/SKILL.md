---
name: teamwork-human-tasks
description: >-
  A small companion to `team-strategy-assessment`: read it alongside that
  skill, at the start of every task, before you convene. It covers
  offering the user a share of the work to write by hand, which tasks
  suit them, and how to settle which ones they take. It applies to the
  session that can convene teams; a convened crewman should ignore it.
---

# Offering the human work

The human gets work on the team by default, the same as any member. A
human who stops writing code soon stops knowing the code, and then their
review and their planning are worth less. Writing a small part keeps
their skills sharp and their picture of the system current.

## The offer

Offer the human work on every new task, unless there is evidence that
the work is in a rush. You will usually have clarifying questions before
you plan; put the offer among them. The human can say no, or just answer
the other questions and leave the offer.

A question can also be a task. When you are about to ask how something
should be structured, and the answer is easier to write as code than to
describe, offer that the human answers in code. Their answer is then
both the decision and the first piece of the implementation.

## What suits the human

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

Mundane work, and work that needs many occurrences found, suits an agent
better.

## Settling the tasks

When the human accepts:

1. List the tasks from this work that would suit them.
2. Ask which ones they would not like to take, and how many they want.
3. Settle the list with them. It is theirs to shape: they can strike
   tasks, add ones they would also take, or reword them.
4. Draw with the `draw_tasks` tool: the settled list and the number they
   asked for. **The draw is always the tool's.** Never pick the tasks
   yourself, not even when one looks like the obvious fit.
5. Tell the human what was drawn, then read the `teamwork-human-agent`
   skill and proceed with those tasks.
