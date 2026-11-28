---
name: paired-with-two-reviewers
description: >-
  Use when the quartermaster writes the code and the change is
  consequential enough to justify two independent reviewers from two
  different model families — security, permissions, money, anything
  where one missed finding is expensive. Same shape as
  paired-with-reviewer, doubled.
---

# paired-with-two-reviewers

The quartermaster does the work; two reviewers read it independently and
from different model families.

## Shape

Two read-only reviewers, two models from different families (say one
Claude and one GPT, or one frontier and one cheap-but-thorough). No
channel between them at first: they answer the same question separately,
so their disagreements are information rather than convergence.

Pick the pair for *difference*, not for redundancy. Two copies of the
same model tend to miss the same things; a cheap model that is
methodical and a frontier model that is imaginative catch different
classes of defect.

**Two different physical models, verified.** Two launches of the same
reviewer definition can draw the same model, which defeats the point.
Check `team_list` after convening: if both members name the same model,
remove one and add it again, or pin the second explicitly with `model`
on the member (a pin skips the draw and is exactly the right tool here).
If only one suitable reviewer model is reachable, run
paired-with-reviewer instead and say why — a second identical pass is
cost without coverage.

## Workflow

1. **Risk list first**, both reviewers, independently. Merge the two
   lists yourself; duplicates collapse, and a risk only one of them saw
   is usually the interesting one.
2. **Write the change**, run the checks, then hand both the same diff,
   requirement and proof command — and do not tell either what the other
   found.
3. **Read both reports side by side.** Where they agree, fix. Where they
   disagree, ask both the same follow-up question on the same evidence;
   an unresolved disagreement is itself a finding to surface to the user,
   not something to average away.
4. **Verify fixes** with both, on the same round. Then rate both, which
   is the point at which their models learn something, dissolve, commit.

## Cost

Two reviews cost two spawns and two contexts. Use it when the blast
radius justifies the spend — not as the default, and never as a
substitute for a clear specification: two reviewers cannot repair a
wrong requirement.
