---
name: team-setup
description: >-
  Use this skill to configure Quartermaster on first run: interview the
  user, write their agent definitions, model priors, authority bounds,
  and mailbox templates, then validate the configuration.
---

# Team setup

Quartermaster ships zero configuration — this skill writes all of it.
The user's answers, not defaults, decide the team.

## Steps

1. **Discover the current state.** Read the team configuration that
   exists: `.pi/team/` in the project and `team/` under the agent dir
   (`~/.pi/agent/team/` by default). Missing everything is normal on
   first run.
2. **Interview the user.** Ask, in one pass:
   - Which providers and models they can actually reach (their keys and
     plans, not the catalog's list).
   - Which roles they want. Suggest the working taxonomy: a read-only
     **scout** for repo exploration, a **builder** for fully-specified
     implementation, a **reviewer** against the repo's review skill, a
     **designer** on vision-capable models for view/CSS changes, plus
     escalation reviewers (security, business logic) if the repo
     handles money, tenancy, or auth.
   - Which relationships should exist between members (who may ask whom
     for what) — these become mailbox templates.
   - Which **team shapes** they expect to use: reading, review, build,
     parallel build, outside research. These are schemas — see
     [Recommended schemas](#recommended-schemas) — and the user's answer
     tells you which of them to point at; the listing itself always shows
     the full catalogue, since nothing is installed.
3. **Write the agent files** to the agent dir (`team/agents/`,
     relocated wholesale by `PI_CODING_AGENT_DIR`; project overrides in
     `.pi/agents/`):

   ```markdown
   ---
   name: reviewer
   description: Reviews a changeset against the repo's review skill. Use
     before requesting merge on non-trivial work.
   tools: read, grep, bash
   spec:
     weights: { reviewing-code: 1.0 }
     temperature: 0.7
     filters: { require: [text], minCostScore: 0.3, minScores: { reviewing-code: 0.75 } }
   ---
   You are a code reviewer. Load the repo's code-review skill and follow it.
   ```

   **One definition, many crewmen.** Do not write a second file to get a
   second instance of a role. The same agent can be launched several times
   under different names when convening (`name` on a `convene_team` member
   or on `add_member`): same prompt and tools, each with its own draw,
   worktree and rating. Per-launch stance goes in the convene's `spec`
   override. Write separate files only when the instructions differ.

   `worktree:` (optional) says where the agent works: `per-member` (its
   own git worktree and branch; the default for any agent granted `edit`
   or `write`), `shared` (the user's tree, for a member that must see
   uncommitted work) or `attach` (reads another member's worktree; only
   for read-only agents). Leave it out unless overriding that default.

   Rules: `tools` is the pre-approved surface — grant `edit` and `write`
   only to builders; absence means read-only defaults. Every agent needs
   a spec (inline in frontmatter — weights, temperature, filters) or a
   direct `model` pin; a member's `model` at convene or `add_member` can
   override that pin for a single deployment. There is no specs file:
   reusable specs live in agent definitions, and the quartermaster builds
   overrides on the fly at convene. Weights are 0-1. `filters.minScores: {dimension: 0-1}` is
   a **requirement**: candidates below the bar are excluded before the
   draw (it reads overrides, then models.yaml, then the evidence mean),
   so write frontier stances as a score floor rather than as a quality
   tilt. Every draw also subtracts an always-on cost penalty from each
   candidate's suitability, so the cheap side of a close call wins a
   little more often — mention `matching.costLambda` (0 disables it) only
   if the user wants pure quality draws. The description is what the
   quartermaster routes on — write it as a when-to-use statement.
4. **Write the model priors** to `team/models.yaml`. Cost is a 0-1 score
   (1 = cheapest), per-account: ask about promotions and plans, not list
   prices. Scores are priors — set them from what the user knows, mention
   `scripts/refresh-scores.cjs` for cost suggestions, and note that
   ratings gathered by the quartermaster refine them over time. This file
   Scores are a **prior belief with weight**, not a fallback: ratings
   refine them as `k` pseudo-trials of your belief (`matching.priorStrength`
   in `authority.jsonc`, default 6), so one rating moves a score without
   overturning it. A model that should move fast (a new arrival) can set
   `prior_strength: 2`; one you hold steady (a considered frontier
   prior), `prior_strength: 12`. This file is also the **spend whitelist**: a model is rated for non-scout specs
   only when it has `scores` here (or a score override), so every model
   the user is willing to pay for needs at least a rough score. A
   `cost`-only entry is price knowledge with no quality judgement and
   stays unrated; evidence never admits a model the user did not list.

   When the user has several interchangeable ways to fill one level (the
   same model at two thinking levels, or two models they rate alike), write
   one **bucket** with `variants` instead of repeating entries:

   ```yaml
   workhorse:
     scores: { code: 0.85, reasoning: 0.8 }
     variants:
       - { name: sonnet-low, model: claude-code/claude-sonnet-5-6, thinking: low, cost: 0.9 }
       - { name: deepseek-high, model: opencode-go/deepseek-v4.1-flash, thinking: high, cost: 0.45 }
   ```

   Scores and ratings belong to the bucket. `name` is required (unique, no
   `#`); `model` defaults to the entry's key, `thinking` to pi's. Variants
   are drawn with odds proportional to `cost` (0 is never drawn unless all
   are 0).
5. **Write the mailbox templates** to `team/mailboxes/<name>.md` —
   `name` and `description` in frontmatter, the preamble as the body.
   Templates carry **no endpoints**: the convene call's channel wiring
   decides who talks to whom. Preambles may reference `${from}` and
   `${to}`, which the engine substitutes at delivery, so role-voiced
   text stays truthful under any wiring. Adversarial review pairs
   should say so explicitly. One template can back any number of
   pairings (`builder -> scout` and `reviewer -> scout` from the same
   file), so write one generic template per relationship kind, not one
   per pair. Wiring the same template with the same endpoints twice is
   an error.

   Both parts are read by the crew: the `description` is listed next to
   the channel in each member's standing instructions, as the reason the
   channel exists, and the preamble is injected into every message that
   travels it. So write the **description as when to use it** ("ask the
   builder what it changed and why, before reporting a finding") and the
   **preamble as the traffic shape** — what a good message on this
   channel is, and what the answer should look like — not as a role
   greeting nobody needs. Members are told to ask before assuming, answer
   where they were asked, and converge before reporting, so a description
   that names the concrete questions the channel carries gives them
   something to act on; a generic one is a label. The description is also
   what the Quartermaster sees when it lists mailboxes to wire, so write
   it for both readers.
5b. **If the repo needs provisioning, write `.pi/team/worktrees.jsonc`.** A
   fresh worktree has no `vendor/`, `node_modules/` or `.env`, so declare
   what a member needs once:

   ```jsonc
   {
     "base": "develop",                       // branch worktrees start from (default: HEAD)
     "setup": ["composer install --no-interaction", "npm ci"],
     "copy": [".env", ".env.testing"],        // exact untracked files, copied before setup
     "keepOnDissolve": false
   }
   ```

   Ask the user what a clean checkout needs to run the tests. `copy`
   takes exact relative paths only: it never copies anything it was not
   told about, so never list secrets the members do not need. `setup`
   commands run with the same authority as a member's `bash`, so treat
   the file like a Makefile. A failure removes the tree and fails that
   member's spawn. Skip the file for repos that need nothing; members are
   then told their tree is bare.
6. **Optionally write `team/authority.jsonc`** — which tool categories
   the quartermaster may approve alone versus which always escalate, plus
   the optional `matching` section (`costLambda`, default 0.15; `priorStrength`, default 6) and
   `wake` section (`reports` / `errors` / `asks` as `"immediate"` or
   `"off"`, `debounceMs`), and `view` (`key`, default `"down"`: enters the
   member strip from an empty prompt).
   The defaults are conservative; only loosen them on the user's
   explicit instruction.
7. **Validate.** Run `/reload`, then `team_list` in a live session: it
   reports the configured counts and every configuration warning. Each
   warning is a real defect or a real decision to record.

Never invent access the user did not confirm. A spec that draws models
the user cannot reach fails at convening with a clear error — the
interview is where that is prevented.

## Recommended schemas

Schemas are the team shapes written down: markdown files with a `name`, a
`description` saying when to use them, and prose describing the workflow.
The `team-strategy-assessment` skill tells the quartermaster to list them at
the start of every task and read the one that matches. They are **best practices, not defaults** —
the package ships the six below, and nothing forces the user's team into
them.

Walk the user through which shapes fit the work they actually expect to
bring, and say plainly that they can copy any of them into
`team/schemas/` to edit — the listing shows both, and the user's copy is
the one to read. The listing is a catalogue, not the user's policy: the
six are always printed, and what the user chooses here — and the shapes
they say they will never use — is what the assessment should act on.
Copying one into `team/schemas/` is how they make it theirs; copy none
silently, and remember that a copy is a *user* schema, not configuration
the engine reads.

- **paired-with-reviewer** — the quartermaster writes, one reviewer reads
  it cold. Four eyes. Recommended for anything non-trivial.
- **paired-with-two-reviewers** — same, two reviewers on two model
  families, independent. For consequential changes where one missed
  finding is expensive.
- **builder-with-reviewer** — one builder implements, one reviewer checks,
  the quartermaster only sanity-checks. The basic two-agent flow, for
  moderate complexity. Wire the pair's mailboxes so their questions settle
  between them instead of arriving as unrefined reports.
- **parallel-builders-with-reviewers** — several builders on discrete,
  non-overlapping tasks, with one or more reviewers. Partition and fix the
  shared contract before anyone starts.
- **full-team** — scout first, then the user's clarification, then a
  reviewer's risk assessment and the builder(s). Do not scout the codebase
  yourself when handing the task to a scout.
- **full-team-with-researcher** — the same, plus a researcher for outside
  knowledge, with mailboxes to everyone: research coordination happens on
  the channels, not through the quartermaster.
