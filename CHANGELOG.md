# Changelog

## [Unreleased]

## [0.9.1]
### Fixed
- A call made in the same step as a team change could see the old team, or
  a half-removed worktree (#91). A step with a tool that writes now runs its
  calls one after another, as listed; steps that only read stay parallel.

## [0.9.0]
### Added
- `compact_member` summarizes an idle member's history (#88). `team_list`
  shows each member's context size, and a warning report arrives when one
  passes 65% of its window. A member whose context was compacted, by this
  or by pi itself, keeps its brief: its model gets it word for word with
  every request.
- Model variants (#86). A `models.yaml` entry is a bucket that may list
  `variants` (`name`, `model`, `thinking`, `cost`): interchangeable ways to
  fill one (cost, capability) level. The draw picks a bucket, then a variant
  by cost odds. `model` also takes `bucket` or `bucket#variant`, and
  `set_cost` a `bucket#variant`. Members keep their variant and
  thinking level through revive and copy; scores, evidence and ratings
  belong to the bucket. Existing files and evidence work unchanged.
### Fixed
- A score override on a target that also had a cost override could be written
  under another target's key in `overrides.yaml`.
- A member refused at pi's login check no longer loses its task or a message
  (#83): what never reached its session stays queued and goes out first. A
  member's first run is retried once before the error is reported, the report
  says whether it has its task, and a "run failed" note clears when it runs
  again.

## [0.8.0]
### Changed
- Tests run on vitest (#80). The standalone smoke scripts under `scripts/`
  are suites under `test/`, and `npm test` runs them; `npm run check`
  type-checks `src` and `test`. Every assertion survives, and each suite
  keeps its own temp dirs and agent dir and restores what it changed. No
  test calls a model.
- `↑` leaves the member strip for the prompt, as `Esc` does; `←`/`→` move
  along it.
### Added
- `team_list` shows each member's session file, so the quartermaster can
  inspect a member with the `pi` CLI, e.g. by forking the session (#73).
- A GitHub Actions workflow runs `npm ci`, `npm run check` and `npm test`
  on Node 22.19 for every pull request and push to `main` (#80).

## [0.7.0]
### Added
- Look at the team from the TUI (#78). A line under the editor shows the
  attached team's members and how each stands, or a dead team that can be
  revived here. `↓` on an empty prompt selects in it (`view.key` in
  `authority.jsonc` changes the key) and `Enter` opens a member: its live
  conversation, its task list, its correspondence with the quartermaster,
  its mailboxes, and its session's details. Read-only. `scripts/smoke-view.ts` and `scripts/smoke-strip.ts`
  cover it.
- Team journal and persisted member sessions, the first step of durable
  teams (#72). Each team record now holds `journal.jsonl`, an append-only
  history from which the team at any revision can be replayed, and the
  members' transcripts as pi session files under `sessions/`, outside the
  project's `/resume` list. `scripts/smoke-journal.ts`
  and `scripts/smoke-member-sessions.ts` cover them.
- Teams detach and reattach, the second step of durable teams (#72). A team
  keeps running through `/reload`, `/new`, `/resume`, `/fork` and `/tree`,
  attached only where it was convened or has since moved forward to. While
  detached it wakes nobody and its permission asks wait; on return, if an
  ask waits or there is a report not yet announced, one digest lists unread
  reports and pending asks. `team_list` shows the other
  running teams, `dissolve_team` takes a `teamId`, and a new team can be
  convened where none is attached. `scripts/smoke-reattach.ts` covers it.
- Revive after quit, the third step of durable teams (#72). A team whose pi
  process has ended is offered in the footer and `team_list`, and the new
  `revive_team` tool brings it back in place: same id, record and worktrees,
  members idle on their models with their own tools, nothing run or resent.
  A vanished worktree is checked out again from its branch.
  `dissolve_team` with a `teamId` also ends a dead team. `worktrees` prune now
  keeps the trees of every team that is not dissolved. `scripts/smoke-revive.ts`
  covers it.
- Copies from earlier points and forks, the last step of durable teams (#72).
  From an earlier entry of the session tree, or a fork, `revive_team` makes a
  new team holding the source as it was there: logs and transcripts cut at
  that point, new branches from the commits recorded then, no uncommitted
  changes, the source untouched. `scripts/smoke-copies.ts` covers it.
- `teamwork-human-tasks` skill and `draw_tasks` tool (#70). A light
  companion to `team-strategy-assessment` makes offering the user work the
  default on every task, unless it is in a rush. When the user accepts,
  the agent lists candidate tasks, the user strikes the ones they would
  not take and says how many they want, and `draw_tasks` draws that many
  uniformly at random without replacement (a Fisher–Yates draw on
  `crypto.randomInt`). `teamwork-human-agent` now covers only handover
  and review; which tasks suit a human moved to the new skill.
- `teamwork-human-agent` skill (#68): the quartermaster can hand the user
  a small, central piece of the work to write by hand. It covers when to
  offer (on request, by judgement with a concrete task, or in place of a
  question about structure that is easier to answer in code), which tasks
  suit a human, how to hand one over (short brief, the main checkout is
  the human's, the task waits on them), and how to review their work with
  one remediation per review.

### Changed
- Member worktrees go under pi's agent directory by default
  (`team/worktrees/<teamId>/<member>`, `location: "agent"`) rather than the
  temp directory, which a reboot may empty. `"tmp"` and `"repo"` remain as
  choices; existing trees stay where they are.

### Fixed
- `read_channel "reports"` marks as read only the reports it returned; a
  tailed read no longer hides older ones (#72).
- A second `convene_team` is refused instead of silently replacing the live
  team (#72).

## [0.6.0]
### Added
- Ratings can be revised (#62). `rate_member` now answers with a rating id
  (`rt<n>`), and the new `revise_rating` tool takes that id, a corrected
  outcome and a required note. The old outcome comes out of the model's
  evidence and the new one goes in on the same dimensions and weights, so
  the store ends as if the corrected outcome had been given first: a
  correction, not a second trial. Ratings live in a global ledger,
  `team/ratings.jsonl`, so a rating stays revisable after its team is
  dissolved. The same bands apply; a revision is refused for an unknown id,
  without a note, or when the evidence store no longer holds the trial.
  A revision lands on all of the rating's dimensions or none, and is
  rolled back if the ledger append after it fails.
  Rating and revising are one locked read-modify-write across sessions
  sharing the agent dir (an atomic `mkdir` lock with per-holder tokens,
  stale locks broken by rename): the store is refreshed from disk before
  every change, so one session can no longer save a stale copy over
  another's evidence, and ids are never handed out twice. An unreadable
  `evidence.json` is refused rather than overwritten.
  `scripts/smoke-ratings.ts` covers the engine path, the lock, rollback and
  a corrupt store; `verify-math.ts` the arithmetic.

### Changed
- `convene_team` now names the `sleep` anti-pattern itself (#63): its
  description and prompt guideline say reports, asks and errors arrive as
  wakes, and a successful convene appends a waiting note telling the
  quartermaster to end its turn rather than `sleep` or poll `read_channel`.
  The note follows the `wake` policy, so switched-off wakes are never
  promised. A skill can go unread; the convene result cannot.
- The `team-strategy-assessment` skill now sends the reader to the
  `teamwork` skill (#64), in its description and up front in its body:
  picking a shape without knowing how a team is run (task briefs, wakes,
  rating, anti-patterns) was leading to strategies chosen on half the
  context. `smoke-schemas.ts` asserts the pointer.

## [0.5.0]
### Added
- Team shapes are codified as **schemas**: markdown files with a `name`,
  a `description` saying when to use them, and prose describing the
  workflow, shipped under `schemas/` and listed by the new
  `team-strategy-assessment` skill. The skill's
  `scripts/list_team_schemas.cjs` is a glorified grep: it walks the
  package's schemas and the user's `team/schemas/` recursively, listing the
  user's files first and printing each path with its raw frontmatter. It
  parses no YAML, emits no JSON and matches nothing: the only filters are
  mechanical (hidden names, non-markdown files, dependency trees), because
  matching a description to the situation is the agent's job.
  The package ships six: paired-with-reviewer,
  paired-with-two-reviewers, builder-with-reviewer,
  parallel-builders-with-reviewers, full-team, and
  full-team-with-researcher. The script filters nothing but machine noise: a
  schema the user keeps in `team/schemas/` is listed alongside the shipped
  one of the same name, in two labelled sections, and the user's copy is the
  one to read. The `teamwork` skill's standing orders open with the
  assessment, and `team-setup` gains a Recommended schemas section that walks
  the user through which shapes suit them: schemas are best practices, not
  defaults, and nothing enforces them. `scripts/smoke-schemas.ts` proves the
  listing: packaging, frontmatter extraction (BOM, CRLF, a block scalar with
  an indented rule line), per-root ordering, seven-level nesting, symlinked
  files, broken and empty frontmatter on stderr, and `~` expansion. The
  teamwork skill also gains a short "Write for the reader" rule: a schema
  or task that ships to every user must not assume this repository's
  toolchain, this team's roles, or this session's context.

### Fixed
- The crewmen's task-list standing instructions carried a sample title that
  read as a literal instruction ("add \"Review builder's 4th iteration\"
  before you start"), and one reviewer added exactly that as its first task.
  Titles are now the member's own, and the text says not to copy one out of
  the instructions.

## [0.4.0]
### Added
- Crewmen keep their own task lists, and the quartermaster can read them.
  Each member gets `task_add`, `task_status`, `task_remove` and
  `task_list` for a list it manages completely itself — todo, in
  progress, done — and the standing instructions say what the list is
  for: it is wholly the member's, only the quartermaster can see it, and
  it never pings anyone. Every event (add, status change, removal) is
  timestamped in one append-only `tasks.jsonl` per team record, and the
  current lists are derived by replay, so a removed id is never reused.
  `team_list` gains a compact per-member summary (counts by status and
  the age of the newest task event), and a new `get_member_tasks` tool
  returns the full detail for one member or the whole team, removed
  members included and marked. That makes the newest task event the
  quartermaster's "last seen" signal between reports. Task events never
  wake the quartermaster and the log is never watched; a stale list is a
  signal, not proof, and the teamwork skill says to check reports before
  concluding a member is stalled.
### Fixed
- Record appends no longer glue a new entry onto a torn line left by a
  crash mid-append. The torn fragment had no trailing newline, so the
  next `appendFileSync` produced one unparseable line and the new, valid
  entry was lost with it; appends now start a fresh line when the file
  does not end in one. Logs already written are unaffected (a torn line
  was and is skipped on read).
- Crewmates are told how to use their mailboxes, not just that they have
  them. Their standing instructions list each channel with the template's
  description as its purpose, and carry a short protocol: ask before
  assuming, answer on the channel you were asked on rather than in a
  report, disagree with evidence and converge before reporting, claim
  shared resources (test runs, dev databases, API quotas) before using
  them, one subject per message citing the id answered. Every delivered
  message names the reverse channel to reply on when the wiring has one,
  and the `send`/`report` tool text says the same: settle first what a
  crewmate can answer, and an unresolved disagreement is itself a finding.
  The teamwork skill gains the pair-discussion pattern and the
  anti-patterns that kept pairs reporting instead of talking; the
  team-setup skill says to write a template's description as *when to use
  it* and its preamble as *the traffic shape*, since both are read by the
  crew. A message names every open reverse channel when the wiring has
  more than one, and none when it has no way back.
- Steering delivery is verified against a real session, not a stub:
  `scripts/smoke-steering.ts` builds an `AgentSession` on the faux provider
  and records every model request. A steer injected as the run starts (the
  fleet's held-steer path) is in the run's **first** request; a mid-run
  steer arrives after the current turn's tool result and before the next
  request; queued steers are drained one per model call, in send order; and
  steering resumes a turn that produced no tool calls. The docs' "usually
  before the first model call" hedge is gone with it.
- A run that stops on an unrecoverable error now changes the member's
  status to `error` and files an engine report (`status: "error"`) with
  the message, so the wake digest notifies the quartermaster instead of
  the member quietly going idle. `team_list` shows the state and the
  note; the quartermaster can wake the member with `message_member`
  (a good run returns it to `idle`), `remove_member`, or do nothing.
  Aborted runs and tool errors the agent recovered from are not errors.
  The fleet follows the session's own run events (`agent_start`,
  `message_end`, `agent_settled`) and reads the run's last assistant
  message: `prompt()` resolves without starting a run when it is queued
  into a busy session or deferred while one settles, so its promise is
  not the signal, and compaction cannot move an event.
  Errors have their own wake switch (`wake.errors`, default immediate),
  independent of `wake.reports`, and arrive in their own digest section.
  Messages queued while a member was working are delivered ahead of the
  next wake-up message, in the order they were sent, and a message that
  arrives while a run is still being prepared is queued behind it instead
  of racing the session into refusing it (every dispatched prompt carries
  a `streamingBehavior`, so the session queues a surprise instead of
  throwing it away).
- A convene member or `add_member` can name an explicit `model` (a
  physical `provider/model-id`). It pins that model for the deployment:
  the spec draw is skipped, and it wins over the agent file's own
  `model` pin. Precedence is explicit choice, then agent pin, then draw.
  The id is checked against the catalog and configured auth, and a bad
  one fails that member instead of quietly falling back to a draw.
  `team_list` marks the member `(explicit)` and the composition record
  keeps how each model was resolved. An empty `model` is refused instead
  of quietly falling through to the pin or the draw, and a chosen model
  that bypasses a spec's filters is flagged at convene — a capability gap
  it actually has ("lacks image input that the spec requires") and the
  score or cost floors that were not applied. The choice still wins, but
  you hear what it skipped.

### Changed
- Mailbox sends steer by default: a crewman's `send` joins the
  recipient's run (delivered at its next model call, held while the run is
  prepared, starting the member if idle), so a question and its answer do
  not each cost a whole run. `wait: true` asks for the old behaviour and
  delivers once the run settles — or at once, starting the member, when it
  is idle or unstarted. A run window takes at most three interruptions in
  total, whoever sends them; after that a message queues, and the send
  result says so. The channel log distinguishes a steer from a
  sender-asked wait, a stale `steer` argument is still honoured by its old
  meaning and called out in the receipt, and the quartermaster's
  `message_member` keeps its own default (wait until idle, `steer: true`
  to interrupt) because its messages are directives for the whole task.
  A quartermaster steer's receipt now says "(steering)" only when it was
  actually steered or held, not when the budget queued it.
- Ratings are banded, and the quartermaster is held to the bands:
  `[0, 0.4)` less than competent, `[0.4, 0.6)` satisfactory (the task to
  the letter), `[0.6, 0.8)` beyond the task, `[0.8, 1]` outstanding
  (half-open: 0.6 is already "beyond the task"). A competent run that did
  only what it was told is around 0.5; 0.8 and above means the work would
  be significantly worse without a unique, non-obvious contribution, and
  `rate_member` refuses such a rating with no `note` naming it.
  The standard is defined once in `src/matching/rating.ts`, the
  `rate_member` tool renders its bands from that table, and the teamwork
  skill, ARCHITECTURE and README restate the same bands. The
  acknowledgement names the band. This makes ratings comparable and the
  top band costly; it does not by itself stop upward drift, which still
  rests on the quartermaster rating against the band instead of against
  the member's peers.

### Fixed
- A delivery could be refused as "Agent is already processing a prompt"
  when it landed in the SDK's settle window: `isStreaming` is false there
  and the fleet's own flags say idle while a deferred prompt is already
  starting its run, so the engine dispatched a second prompt and filed the
  refusal as a run error against a healthy member. The engine now treats
  that refusal as ordering, not failure: the input goes back at the head
  of the delivery queue — whole, with a steer's budget slot refunded —
  and the next settle delivers it. Only a refusal that arrived before any
  run of that dispatch started is put back: once a run of its own started,
  the refusal is another prompt's failure surfacing through the finished
  run, and re-queueing would deliver the already-run message twice. That
  case is reported instead, and the report carries the input so it can be
  re-sent — session events carry no input identity, so the engine reports
  rather than guesses whose prompt was refused. A settle is ignored rather
  than read as a run's end in two cases: a prompt is still being admitted
  (the session deferred it in its own settle window, so it has no verdict
  yet), or a start the session admitted has not announced itself with
  `agent_start`. The second is the refused start: the agent refuses it
  inside `_startRun`, whose `finally` emits the settle *before* the
  rejection surfaces, and a real run always announces itself first — so
  no flag or counter bookkeeping after the fact is needed. Each admission
  closes exactly once (a refused start reports "started" and then
  rejects), a pending start keeps the gate set, and the queue is flushed
  on the tick after the settle rather than from inside the session's
  settle, so the engine's own prompts are never deferred into a window
  the session may drop. So a refused start cannot flip a live member
  idle, re-flush its queue in a loop, or swallow a real run's settle and
  failure.
  Known assumptions, since the session events carry no start identity:
  - A start reported "started" is followed by `agent_start` or by a
    settle; a settle while one is pending is the refused start's (its
    `finally` emits before the refusal rejects).
  - A refused start's settle can arrive after the winning run's next
    `agent_start` (both chains interleave at microtask distance; no
    extension needed). That start is consumed instead, so for a moment
    the refused start's settle is read as a run's end: the member idles
    mid-run, its steer budget resets, and an errored winner can be
    reported twice. Nothing is lost or delivered twice.
  - A throw between "started" and the run releases the pending start on
    rejection; one inside the try after a run started does not.
  - Unowned refusals file the input text, so re-sending it after the
    message actually arrived duplicates it — an operator error, not an
    engine one.
  - If a prompt is still being admitted after roughly fifty retries, the
    queue is delivered with the admission open; the session then queues
    or refuses it.
- Steering no longer errors with the SDK's "Agent is already processing"
  refusal. A steer to a member whose run is in flight is queued into that
  run's steering queue and delivered at its next model call; a steer that
  arrives while the run is still being prepared is held in the engine's
  queue and injected as the run starts (so a refused or abandoned run
  counts it as undelivered); a steer to an idle member starts a run.
  Follow-ups keep their own queue, delivered after the run settles, and a
  steer never absorbs them.
- A failed `add_member` lost the reason along with the member: the team
  was left unchanged, but the note vanished with the dropped crewman.
  The rejection reason now rides on the result's warnings, so a spec-less
  agent or an unusable model id says why it was not added.
- `rate_member` on a member whose agent names no spec reported success
  while writing nothing: there were no dimensions to update. It now
  refuses and says why, instead of reporting evidence that never landed.
  A bare model pin, or an explicit model without a spec, has nowhere to
  be rated.
- `rate_member` also refuses a member that never resolved a usable model
  (a failed convene, a bad explicit model): rating it wrote evidence
  against a model id that may not exist. The rating resolver carries the
  member's state, and the engine refuses with the member's own note. A
  member whose *run* stopped on an error is a real outcome and stays
  ratable; only one that never started is refused.
- A member that failed during convene no longer counts as an active
  channel endpoint. A mailbox wired to or from it does not open, and the
  convene warnings say the channel will not open instead of leaving the
  rest of the team pointed at an endpoint that can never receive.

## [0.3.0]
### Added
- One agent definition can be launched several times under different names:
  `convene_team` members and `add_member` take an optional `name`
  (`builder` as `builder-a` and `builder-b`). Each is its own member with
  its own draw, worktree, channels and rating; `team_list` shows
  `builder-a (from builder)`. Per-launch stance comes from the convene's
  `spec` override.

### Fixed
- A member that asks a question can now be answered: every send tells the
  sender whether the recipient has a mailbox back, and names it, so a
  member with no way back stops waiting instead of hanging. The `send`
  tool description says replies arrive as later messages and cannot be
  polled.
- Channel changes reach the members they affect. Opening or closing a
  mailbox (and the `mailboxes` of `add_member`) queues a short notice for
  both ends, delivered ahead of their next message; a not-yet-started
  member learns the current channels from its standing instructions.
  Previously running members never learned a channel existed.
- `team_list` "unread reports" counted every report ever written. It now
  counts only reports newer than your last `read_channel "reports"`.
- Identical warnings (for example the unrated-candidates note, once per
  drawn member) are reported once.
- Wake digests name the team they came from and how old each report is,
  so one that arrives late (after a long turn, or after a dissolve) cannot
  be mistaken for news from the running team.
- The `worktrees` listing no longer fails when a tree is removed while it is
  being listed.
- `team_list` with no team shows each agent's `worktree` setting.
- Provisioning is gated on project trust: when pi does not trust the
  project, the `setup` and `copy` in its `.pi/team/worktrees.jsonc` are
  skipped (members still get their own tree, bare, and the convene result
  says why). `setup` is shell from the repository, and pi gates project
  config on trust for the same reason.

### Changed
- Ratings now refine your scores instead of replacing them. A `models.yaml`
  score (or override) is a beta prior worth `k` pseudo-trials
  (`matching.priorStrength` in `authority.jsonc`, default 6; per-model
  `prior_strength` in `models.yaml`). One strong rating can no longer drop a
  model below its prior or flatten models with different priors; the prior
  fades as evidence accrues. Dimensions you never scored keep the old
  Beta(1,1) start. Existing `evidence.json` needs no migration: counts are
  re-anchored when read, so editing a score or `k` takes effect on the next
  draw. `priorStrength: 1` is the closest to the old behaviour. `minScores`
  gates are unchanged.
- Crewmen are told what their mailboxes are for: they are sanctioned by the
  Quartermaster, using them lightens its load, and the recipient already
  knows the sender, so no introductions are needed. The statement appears
  in the member's standing instructions (whenever it has an outbound
  channel) and in the `send` tool description.

### Added
- Per-member git worktrees. A member that can write (`edit`/`write` in its
  tools) now works in its own worktree on its own branch,
  `quartermaster/<team>/<member>`, started from `HEAD` (or the configured
  base), so one member's blunt command can no longer touch your tree or
  another member's. The session's cwd is the tree. Read-only members share
  your tree as before. Agent frontmatter `worktree: shared | per-member |
  attach` and the convene / `add_member` fields `worktree` and `attachTo`
  override this; `attach` places a read-only member in another member's
  tree. The primary tree's HEAD, index and branch are never touched,
  members are told never to push, and reports carry the branch and path.
  Racing two builders now gives two branches and a real diff.
- `.pi/team/worktrees.jsonc` declares provisioning once: `base`, `setup`
  commands (run once per tree, in it, with a timeout), `copy` of exact
  untracked files from your tree (`.env`), `keepOnDissolve`, `location`
  (`tmp`, or `repo` under `.quartermaster/`), and `default`. A failed copy
  or setup removes the worktree and fails that member's spawn, naming the
  cause; no half-provisioned trees. With no config the tree is created bare
  and the member is told so.
- Lifecycle: trees persist while a member is idle, and are removed with the
  member or at dissolve unless dirty (uncommitted work is kept and reported)
  or `keepOnDissolve`; a branch with commits is never deleted. A new
  `worktrees` tool lists every quartermaster tree of the repository (team,
  branch, clean or dirty, commits ahead, live or unclaimed) and prunes
  unclaimed ones, which works with no team convened. Outside a git
  repository members fall back to your tree with a loud warning.
- `team_list` with no team convened now lists the configured agents
  (description, tools, spec) and mailbox templates (description), so a convene
  is planned from what the user actually has.
- teamwork skill: worked examples (single member, implementer+reviewer pair,
  exploration-first trio, specialists), written with placeholder roles, real `convene_team` arguments and the
  anti-patterns each avoids, plus `skills/teamwork/agent-files.md`, a
  field-by-field agent file reference with a prompt-body skeleton.
- `open_mailbox` and `close_mailbox`: manage channels on a live team,
  separately from `add_member`. Closing is the quartermaster's first admin
  lever: delivery stops at once, the log is kept, and `open_mailbox`
  revives the same channel. Both are recorded in `composition.jsonl`.
- `add_member` and `remove_member`: change a live team without dissolving.
  Adding draws one member under the usual gates (a failed draw leaves the
  team unchanged), with an optional task (omit to add armed) and optional
  `mailboxes`. Removing refuses while the member is working or has
  pending asks; `force` interrupts it and denies the asks with a recorded
  note. Removed members keep their place in the record (`team_list` shows
  added/removed markers), their channels close with logs preserved, and
  `rate_member` still works for them. Composition history is appended to
  `composition.jsonl`. Later members' spawn prompts list the current team.
- One mailbox template can back many wirings. A template wired once keeps
  its channel name and log; wired more than once, each pairing gets
  channel `<template>__<from>--<to>` with an isolated log. `read_channel`
  accepts the template name (all wirings), the channel id, or `from--to`.
  Wiring the same template with identical endpoints twice now fails convene.
- `convene_team` member `task` is optional. With no task (omitted or `""`) a
  member convenes armed: model drawn, channels open, no session run and no
  tokens. `team_list` shows it as `idle (not started)`. The first
  `message_member` (or channel delivery) starts it and is its first input;
  `steer` on a never-started member behaves like a normal message. A
  whitespace-only task fails convene with a clear error.

## [0.2.0]
### Fixed
- The spend whitelist is a whitelist again. A model with no entry — or an
  entry that only names a cost — could draw for a spec that did not set
  `allowUnrated`, and did so on evidence left behind by earlier runs.
  Ratings (evidence) now only refine models you actually listed: an entry
  with `scores` in `models.yaml`, or a score override, is what makes a
  model rated. A cost-only model stays unrated, evidence on an unlisted
  model is inert until you list it, and `allowUnrated` still gambles on
  unknowns exactly as before. If you were relying on a model that had
  drifted into draws through evidence, either score it in `models.yaml`
  or set `allowUnrated` on the specs that may scout it.
- The empty-rated-pool error now says why: "no scores in models.yaml or
  overrides; evidence refines, it never admits".

### Added
- Cost always factors into draws: every suitability loses
  `costLambda * (1 - costScore)` before the softmax, with `costLambda`
  defaulting to 0.15, so a spec that forgets cost cannot be cost-blind.
  A model's total cost influence is its spec cost weight's term plus this
  fixed penalty. It is a penalty, not a gate — models that share a cost
  score keep their exact relative odds at any lambda, and equal-quality
  models no longer tie when one is cheaper. The knob lives in
  `authority.jsonc` (`matching.costLambda`; 0 restores the pre-0.2.0
  distribution). There is no per-spec opt-out; frontier stances belong in
  `minScores`.
- `minScores` spec filter: `filters: { minScores: { "reviewing-code": 0.75 } }`
  excludes candidates below the bar before the draw — a requirement
  rather than a weight tilt, so it reads the deterministic score stack
  (override, then `models.yaml`, then the evidence mean) and never the
  Thompson sample. A candidate with no score at all on a gated dimension
  fails the gate, and the run reports how many were excluded that way.
  An emptied pool errors naming the gate and its threshold. `minScores`
  rejects the `cost` key with a pointer to `minCostScore`.
- `scripts/verify-math.ts` asserts the cost penalty's arithmetic and
  `scripts/smoke-matcher.ts` asserts every acceptance case of both
  changes (unlisted-model admission, cost-only models, score floors,
  lambda 0, equal-cost odds).
- **The quartermaster is no longer pull-only.** Peer sessions no longer
  die unread: a report or a permission ask landing in the active team's
  record wakes the quartermaster on its own, with no user ping. A wake is
  a short digest — report ids, member, status and one summary line; ask
  id, member and the requested action, pointing at `pending_asks` /
  `resolve_ask` — never the payload: the record stays the blackboard and
  `read_channel` still holds the detail. A debounce window (default 2s)
  merges a burst into one notice. Mailbox traffic between members never
  wakes anything; `channels/*.jsonl` is not watched at all. Wakes arrive
  as follow-ups, so a running turn is never steered, and they never
  impersonate the user. Directory events are best-effort: a null filename
  drains anyway and a 30-second sweep drains unconditionally, so a missed
  event delays a notice instead of stranding an ask. The `wake` section of
  `authority.jsonc` switches `reports` and `asks` between `"immediate"` and
  `"off"` (both off is exactly the old pull-only behavior) and sets
  `debounceMs`.
- `scripts/smoke-wake.ts` drives the watcher against a fixture record:
  burst coalescing, digest content, channel traffic staying silent, the
  follow-up delivery shape, policy off, retargeting, sweep idempotence, and
  a loud report of unreadable record lines.

### Known boundaries and issues
- A project `models.yaml` entry replaces the user entry of the same name
  wholesale, so a project entry carrying only `cost:` also drops the
  user's `scores`. Under the new whitelist that entry no longer exists as
  far as rating is concerned, so the model drops out of non-`allowUnrated`
  draws entirely. Write project entries complete, or leave them to the user
  file.
- A gated dimension with no score anywhere excludes the candidate
  (absence is not a rating). The draw notes how many were excluded that
  way, but a model with no scores at all cannot satisfy a `minScores`
  spec — list it in `models.yaml` first.

## [0.1.1]
### Fixed
- Project configuration discovery stops at the git repository root. A
  repository without a `.pi` directory no longer walks up past its own
  root and mistakes the global agent directory for project configuration.
  `.git` counts as a directory or a file, so worktrees and submodules are
  roots too — see the boundaries note below.
- `require` in `models.yaml` is now enforced, as a veto rather than a
  claim. When an entry declares the input modalities it accepts, the
  effective input for a spec's capability filter is the model catalog's
  list intersected with the entry's: the file can remove a modality the
  catalog advertises, never add one the catalog omits. A malformed list
  (a scalar, an empty list, non-string entries) warns and is ignored,
  leaving the catalog input in force. Previously the field was loaded
  and ignored.
- Configuration warnings report why frontmatter failed to parse — the
  YAML parser's own reason (for example an indentation error with its
  line and column, or a missing closing fence) instead of a blanket
  "no frontmatter at line 1".

### Known boundaries and issues
- The discovery walk stops at a `.git` marker, so a worktree or submodule
  is its own configuration root: a superproject's `.pi` does not apply
  inside a submodule. A directory tree with no repository anywhere still
  walks to the filesystem root, so a session started in a non-repo
  directory under `$HOME` can still reach `~/.pi`.
- A project `models.yaml` entry replaces the user entry of the same name
  wholesale, so a project entry carrying only `cost:` also drops the
  user's `scores` and `require`. Pre-existing behaviour, unchanged here.

## [0.1.0]
### Added
- Engine scaffold: the full quartermaster tool surface, inert until configured.
- Configuration model and discovery, consolidated under pi's agent
  directory (relocated wholesale by PI_CODING_AGENT_DIR): agents and
  mailbox templates as markdown, models.yaml, authority.jsonc —
  validated with loud warnings, never throws on one bad file. No specs
  file: specs are inline in agent frontmatter or built on the fly.
- Matcher and evidence store: filter then softmax draw, Thompson
  posteriors from outcome-shaped ratings, machine-owned overrides.yaml
  for durable facts with provenance, unrated models excluded unless a
  spec scouts them.
- Fleet lifecycle: in-process child sessions through the pi SDK, one
  model drawn per convening, constitutional introduction assembled in
  code, the record as blackboard.
- Mailboxes and reports: preamble templates without endpoints — the
  convene wiring is the single authority, with ${from}/${to}
  substitution at delivery — busy-recipient queues, JSONL traffic
  logs, message_member with mid-run steering, tracking numbers on
  reports (r1, r2, ...) and messages (m1, m2, ...), everything
  readable on demand.
- Permissions: pre-approved tools, ask-the-quartermaster with a
  file-mediated wait, escalate-only categories that demand the user's
  confirmation, unresolved asks time out denied.
- Skills: team-setup (first-run configuration by interview) and
  teamwork (the quartermaster's standing orders, rate at return-time).
- refresh-scores.cjs: suggested cost priors from public catalog data;
  never writes your files.
