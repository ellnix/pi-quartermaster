---
name: full-team-with-researcher
description: >-
  Use when the task needs knowledge from outside the repository — a
  third-party API's real behaviour, a library's migration path, a
  standard's requirements, prior art in other projects — on top of the
  codebase exploration of full-team. The researcher works the outside
  world; the scout works the repo.
---

# full-team-with-researcher

The full team, plus a researcher for what the repository cannot tell
you. Both discovery roles keep working while the builders implement.

## Shape

- **Scout** — the repository: where the code is, how the repo already
  does things, what the tests say.
- **Researcher** — outside the repository: documentation, source of a
  dependency, upstream issues, standards, comparable implementations.
  Give it questions, not topics, and say what would count as an answer.
- **Builder(s)** and **reviewer(s)** — as in full-team.
- **The researcher gets a mailbox with pretty much everyone, in both
  directions.** It is the role most often asked follow-ups, and the one
  whose findings change other people's work mid-flight. A builder that
  needs to know how a dependency actually behaves should ask the
  researcher directly instead of routing the question through you; a
  reviewer that suspects an upstream constraint should too — which means
  a channel into the researcher *and* one back out to the asker, or the
  answer has nowhere to go. The researcher is encouraged to coordinate
  its own research with whoever needs it and to share results on those
  channels rather than reporting everything upward. Sharing on channels
  does not replace milestone and final reports to you.

Do not let research become an argument between agents with no source.
The researcher's answers must cite what they are based on — a doc page,
a source file, a test — and an unsourced claim goes back for a source
rather than into the builder's spec.

## Workflow

1. Dispatch the code questions to the scout first, as in full-team, and
   nothing else starts before its report — with one deliberate exception:
   **research questions that come from the user's task rather than from
   the map may be dispatched in parallel**, since the researcher does not
   need the scout's report to start on them. Research that depends on
   what the scout finds is asked after the report.
2. Ask the user the design questions you already hold while the scout
   digs; ask the clarifications the two reports make specific once they
   are in. Nothing else waits on the map except the questions that
   depend on it.
3. Reviewer risk assessment over the combined picture.
4. Builders implement; the pair mailboxes and the researcher channels
   carry the questions the reports did not answer. Research results may
   change the spec mid-flight — say so to the builders explicitly rather
   than letting a message on a channel be the only record.
5. Review, verify, sanity-check, rate every member, dissolve, merge.
   Research findings that outlive the task belong in the commit message
   or a comment in the code, not only in the record.

## Good fits

Integrations against a service or library whose behaviour is uncertain;
migrations with a documented path; work governed by an external
standard; any task where guessing an API's semantics would be the
expensive kind of mistake.
