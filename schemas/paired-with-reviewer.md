---
name: paired-with-reviewer
description: >-
  Use when the quartermaster will write the code itself and one
  independent reviewer should read it with a clean context — the four
  eyes principle. The default for any non-trivial change that is too
  small or too tangled to hand to a builder.
---

# paired-with-reviewer

The quartermaster does the work; one reviewer sees it cold. Always worth
it unless the task is genuinely trivial — a one-line fix, a typo, a
question.

## Shape

One read-only reviewer, one model, no channels. The quartermaster is the
only other party: it hands over the requirement and the diff and takes
the report back.

Give the reviewer the issue text, the diff, and the command that proves
the change (`npm run check`, the smoke script, the test file) — not your
own reasoning. A second pair of eyes that has read your conclusions is
not a second pair of eyes. The reviewer works in the tree where the
change lives, so it can read the files the diff touches and run the
checks itself.

## Workflow

1. **Risk list first** when the approach is contested or the change is
   risky: the reviewer reads the requirement and names what could go
   wrong, before a line is written. One round, then write.
2. **Write the change.** Run the checks yourself before handing over. A
   reviewer that spends its first round on a type error has been wasted.
3. **Review round.** The reviewer reads the diff and the surrounding
   files, reports findings by severity — each with the condition under
   which it manifests and the concrete change — and ends with a plain
   READY or NOT READY.
4. **Verify fixes.** Hand the same reviewer the fix-verification round.
   A reviewer that reviewed the diff reviews the fix; do not swap it for
   a cheaper model mid-stream.
5. **Rate, dissolve, then commit.** The reviewer's evidence is worth as
   much as its review; an unrated review is a wasted session.

## Good fits

Focused changes — one issue, one mechanism, a handful of files — where
the user's own review will be light, and correctness matters more than
throughput. Skip it only when the reviewer would cost more than the
change.
