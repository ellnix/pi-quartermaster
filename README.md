# pi-quartermaster

A pi package that lets your main pi session — the **quartermaster** —
convene, equip, and govern a team of sub-agents: different agents,
different models, drawn stochastically from pools you define, talking
through sanctioned mailboxes whose preambles you author.

The quartermaster equips the team. It does not command tactics — the
agents' own skills do that.

**Status:** v0.8.0 — engine implemented (fleet, mailboxes, permissions,
matcher, evidence, skills). Read [ARCHITECTURE.md](ARCHITECTURE.md) for
the design and its rationale.

## Install

```sh
pi install npm:pi-quartermaster
```

Installs at user level: active in every repo, no per-repo setup, nothing
committed to the repos it works in. Ships zero configuration — run the
`team-setup` skill to configure your team, your model priors, and your
mailboxes.

## Configure (once)

```
# everything under pi's agent dir, relocated wholesale by
# PI_CODING_AGENT_DIR:
team/agents/<name>.md            # members: description, tools, inline spec
team/mailboxes/<name>.md         # channel templates: preamble (no endpoints —
                                  # the convene wiring decides who talks to whom)
team/schemas/<name>.md           # optional: your own team shapes, or edited
                                  # copies of the shipped six (both are listed);
                                  # user-level only — no project .pi/team/schemas
team/models.yaml                  # score priors + cost (yours, never machine-rewritten)
team/authority.jsonc              # which tool categories the quartermaster
                                  # may approve alone vs. must escalate
```

A `models.yaml` entry is a **bucket**, one (cost, capability) level:

```yaml
workhorse:                  # a bucket: scores, overrides and ratings belong to it
  scores: { code: 0.85, reasoning: 0.8 }
  variants:                 # interchangeable ways to fill it
    - { name: sonnet-low, model: claude-code/claude-sonnet-5-6, thinking: low, cost: 0.9 }
    - { name: deepseek-high, model: opencode-go/deepseek-v4.1-flash, thinking: high, cost: 0.45 }

anthropic/claude-opus-4-8:  # no variants: a bucket of one, named after its model
  scores: { code: 0.9 }
  cost: 0.15
```

A variant has a `name` (unique in its bucket, no `#`) and optionally `model`
(default: the entry's key), `thinking` (`off`, `minimal`, `low`, `medium`,
`high`, `xhigh` or `max`; default: pi's) and `cost`. The draw picks a bucket,
then one of its variants with odds proportional to variant cost (1 = cheapest;
a cost of 0 is never drawn unless every available variant is 0). A variant
with no login, without an input the spec requires, or below `minCostScore` is
left out. `set_cost` takes `bucket#variant`, a model id or `provider/<id>`,
not a bucket name. A member's `model` (at `convene_team`, `add_member` or in its agent
file) takes a bucket, `bucket#variant` or `provider/model-id`. Switching
provider when one hits its limit mid-run is not done for you.

Project overrides live in `.pi/agents/` and `.pi/team/` — optional, and
fine to never use.

`node scripts/refresh-scores.cjs [provider ...]` prints suggested cost
priors from public catalog data. It never writes your files.

## Use

The `teamwork` skill carries the standing orders; the tools are the
surface:

| Tool | Purpose |
|---|---|
| `convene_team` | spawn members with drawn models (or one pinned per member); declare the channel wiring |
| `team_list` | with no team: the agents and mailbox templates you can convene; with one: members, states, workspaces, open channels, pending asks, unread reports, and each member's task summary and session file (`pi --fork` it to inspect) |
| `get_member_tasks` | the members' own task lists in full: titles, statuses, created/updated times. The quartermaster's "last seen" signal; never urgent, never a wake |
| `add_member` / `remove_member` | change a live team without re-drawing everyone; removed members stay in the record and stay ratable |
| `compact_member` | summarize an idle member's history; `team_list` shows context sizes, and a warning arrives at 65% of the window |
| `open_mailbox` / `close_mailbox` | wire or shut a channel mid-flight; a closed channel keeps its log |
| `worktrees` | list or prune the git worktrees members work in |
| `read_channel` | mailbox traffic or reports, on demand — plain JSONL, analyze freely |
| `message_member` | quartermaster-to-member guidance; `steer` interrupts mid-run |
| `rate_member` | outcome rating by member → weighted evidence (rate at return-time, in bands; 0.8+ needs a note); answers with a rating id |
| `revise_rating` | correct an earlier rating by id when a later review changes the verdict: the old outcome comes out of the evidence, the new one goes in |
| `set_cost` / `set_override` | durable facts with provenance |
| `pending_asks` / `resolve_ask` | permission asks; escalate-only needs the user's words |
| `dissolve_team` | collect, dispose, keep the record |

Members that can write work in their own git worktree on their own
branch, so nothing overwrites anything, including your tree
(`.pi/team/worktrees.jsonc` declares what a fresh tree needs).

Each member's model is drawn once from its spec, or pinned by its agent
file. Naming `model` (a physical `provider/model-id`) on a convene member
or on `add_member` overrides both for that deployment: the choice is
checked against the catalog and configured auth instead of silently
falling back to a draw, `team_list` marks it `(explicit)`, and the
record keeps how every model was resolved.

Members get `report`, `send`, and `request_permission` — their only
channels — plus `task_add`, `task_status`, `task_remove` and
`task_list` for their own task list: wholly self-managed, visible only
to you, and never a wake. Keep an eye on it: a stale list is a signal
that a member may be stalled, never proof. A send joins the recipient's
run by default, delivered at its next model call, so a question and its
answer do not each cost a whole run; `send { wait: true }` holds the
message until the recipient is idle. The quartermaster's
`message_member` waits by default and steers only when it says
`steer: true`. A member's standing instructions list its channels with
the template's description as the reason each exists and the protocol for
using them (ask before assuming, answer where you were asked, converge
before reporting, claim shared resources); a delivered message names
every open reverse channel to reply on, and none when there is no way
back. Reports carry tracking numbers (`r1, r2, ...`), messages too
(`m1, m2, ...`), so all three parties steer by reference. All traffic is
logged to the team record and readable on demand. Mailbox traffic stays
on demand; reports and permission asks also arrive as short wake digests
(ids and one-line summaries), so a blocked member or a finished task is
not missed while you are away. A run that stops on an
unrecoverable error changes the member's status to `error` and files an
engine report with the message, which wakes you through its own switch
(`wake.errors`, separate from `wake.reports`). The `wake` section of
`authority.jsonc` turns any of these off.

## Looking at the team

While a team is attached, a line under the editor shows its members and how
each stands: `●` working, `○` idle, `✗` error, `†` dead. A dead team that can
be revived here is shown too. Press `↓` on an empty prompt to select in it,
`←`/`→` to move, `Enter` to open a member and `↑` or `Esc` to go back.

The member's view has five tabs: its conversation, live; its own task list,
with each task's status and age; what it and the quartermaster wrote to each
other, permission asks included; its mailboxes, the latest to get a message
first; and its session's details: model, tokens, cost, context, turns,
session file, worktree and branch. `PageUp`/`PageDown` go from one message,
tool call, task or letter to the next, the arrows and the wheel line by
line, `space` and `b` screen by screen. The view is read-only and adds
nothing to anyone's context. If another extension wants `↓`, choose another
key in `authority.jsonc`: `"view": { "key": "alt+t" }`. With an editor
installed by another extension, the key works only if that editor extends
pi's `CustomEditor`.

## Team schemas

The team shapes are written down as **schemas** — markdown files with a
`name`, a `description` saying when to use them, and prose describing the
workflow. They are advice, not engine configuration: the quartermaster
reads one and puts it into motion. The package ships six (review pair,
two-reviewer pair, builder+reviewer, parallel builders, full team, full
team with researcher); the `team-strategy-assessment` skill instructs the
quartermaster to list them at the start of every task. A copy the user keeps in `team/schemas/` is
listed alongside the shipped one of the same name, and is the one to
read.

From the package root:

```sh
node skills/team-strategy-assessment/scripts/list_team_schemas.cjs
```

## Development

```sh
npm run check                  # tsc --noEmit (strict) over src and test
npm test                       # vitest run: every suite under test/, no model calls
pi -e .                        # load the package locally: extension + skills
node scripts/refresh-scores.cjs            # prior suggestions
```

## License

MIT
