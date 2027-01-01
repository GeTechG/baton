# baton

Scheduler and agent runner on top of [Lific](https://github.com/VoidNullable/lific), a single-binary local issue
tracker. Lific holds the issues and is the UI; baton decides **when** each issue runs and **who** takes it, and runs
the coding agent for it in a git worktree of your own checkout. It does not say how a repo is run: branches, PRs, CI,
merging and who sets `done` come from the agents' instructions (`agents/*.json`) and the repo's own `AGENTS.md`, unless a
project turns on the land queue (`land`, below): then baton merges, gates and pushes what the agents hand over.

Write project and agent instructions in English. New Lific issue titles and descriptions are written in Russian,
including follow-up issues, defect reports and issues filed by the milestone. Preserve commands, paths, identifiers,
stage names and quoted output as written.

- **Waves:** humans file issues as `todo`. Up to `maxWave` (default 5) workers run at once. An `active` issue waiting
  to retry a check keeps its footprint but frees its worker slot. When slots are free, baton asks the orchestrator
  to fill them. One model call sees all eligible parked issues first and up to `maxWave` new candidates.
  Hard gates always apply. In board order, Baton prefers new tasks whose paths are disjoint from work in progress,
  known footprints of returning workers and earlier picks. Where `overlap` is enabled, conflicts fill unused places
  in board order. Once enough candidates exist including fallbacks, only known footprints are scanned further so a
  wave cannot trigger estimates of the entire backlog. The model sees descriptions, footprints, blockers and comments,
  what is in work, the number of free slots, the other open and recently closed issues,
  every agent's name and description, and each project's `AGENTS.md`. It answers which issues start now (at most one per
  free slot) and which agent takes each; baton starts them. An offered issue it does not start is **refused**: it is
  left out of the offer, so the next wave (on the next tick) is asked about the issues behind it, and one refused issue
  that overlaps the rest cannot hold the whole queue. A refusal lasts until the open issues change (a slot comes free,
  an issue in work closes, goes to `in_review` or is parked, a new board order, an edited issue, a new blocker or
  label) or a person comments on that issue. When it starts nothing, its one-line reason goes to `bridge.log`; once
  everything startable is refused and nothing is in work either, one wrong "nothing" would hold the queue until somebody
  touches an issue, so it is asked again from the top 1, then 5, then 15 minutes later (`waveRetrySec`, seconds;
  `[]` = never); after that its answers stand until something changes.
  For an issue it leaves out it may also fix the board, with a line baton applies and explains in a `Bridge:` comment
  on the issue: `<KEY> after <OTHER>` makes the open issue OTHER its blocker (not one that would close a cycle),
  `<KEY> duplicate <OTHER>` asks a person to compare two open issues, and `<KEY> human` asks for a decision about an
  obsolete or unclear issue. Both requests add `needs-human`. Baton shows linked duplicates with their current
  statuses and checks that a proposed duplicate is still open before parking an issue. `bridge.log` shows each action as `fix`.
- **Hard gates** the orchestrator cannot override: `backlog` (move it to `todo`), open blockers (Lific's native
  "blocked by" links, across projects too), the `needs-human` label, an assignment to a person (Lific's "any person" or
  named people; an unassigned issue is the agents', and a running one assigned to a person parks), and a `footprint` property (estimated if
  missing) that overlaps an issue of the same project that is `active` or `in_review` (not in a project with `overlap`, below).
  Each worker run, including a resume, gets the project's footprint policy. Work within the agreed task under
  `sharedPaths` needs no footprint entry. With `overlap: true` the worker adds other missing required paths before editing,
  preserving the rest of the footprint. Otherwise the worker requests repo-relative paths on the issue and ends its turn.
  Baton parks the issue, adds the paths to the footprint automatically, and runs it when the normal blockers and overlap
  checks permit. Existing requests from the old approval workflow are applied automatically and release their approval hold.
- **Agents:** one JSON file each (`name`, `model`, `description`, `instructions`) in `agents/` — `worker`, a
  project-independent worker that takes the process from the repo's `AGENTS.md`, `advisor` for focused consultations,
  and `orchestrator` — plus your own in
  `local/agents/` (gitignored; `agents` in `config.json` names another directory; a file with the same `name` replaces
  the base one). The orchestrator (`orchestrator` in `config.json` names another) never gets an issue: baton reads
  its provider, model and instructions, which give extra guidance for the choice. Files are read every tick: no restart to edit one.
- **Runs:** one git worktree per issue, kept until the issue closes. A later run of the same agent resumes the
  conversation and reuses the build output. On every launch in an existing worktree, including a new session,
  a hand-off or a consultation, the launcher fetches the configured base into a worktree-private Git ref.
  The prompt identifies the base commit and root `AGENTS.md` blob so the agent can read the current workflow
  without updating the issue branch, index, `FETCH_HEAD` or `origin/<base>`. The refresh runs outside the scheduler
  tick with a 15-second fetch timeout. A missing file or unavailable base is reported in the prompt. Existing
  human holds and scheduling rules are unchanged.
  The worktree hangs off the project's local checkout
  (`path`) at `<path>.wt/<KEY>`, detached at `origin/<base>`; the agent makes its own branch. A checkout that is a git submodule works too: when the repo has `extensions.worktreeConfig` on, a
  new worktree would inherit the module's `core.worktree` (git would see every file as deleted), so baton gives it its own (`git config --worktree`), also for the land and milestone worktrees. The agent process starts
  in that worktree, so the selected CLI loads the repo's instructions and settings according to its usual trust policy. An `active` issue is the agent's to
  move: baton starts it again whenever its process has ended, parks it back to `todo` (it is offered again in the next
  wave) while it waits on a blocker or a human, and after `maxRuns` (default 3) runs of one agent in a row with nothing
  to show adds `needs-human` instead of burning tokens. A run the account's usage limit cut off (Claude Code's
  `usage_limit_reached`, a Codex turn that reports its usage limit, or an Antigravity CLI quota error) does not count; no agent and no wave starts until the reported reset, or for 15 minutes when no usable reset time is available (including a Codex worker with a separate `AGENT_TZ` setting) (`bridge.log`:
  `limit <KEY> run not counted, agents wait until <time>`, UTC like the rest of the log). When the issue closes, baton removes its worktree and first stops
  every process still running in it (cwd inside the worktree or a path into it on the command line: the agent's
  background commands, dev servers): SIGTERM, SIGKILL 3 s later; `bridge.log` says `cleanup <KEY> killed <n>`.
  The local branch the worktree had checked out (it lives in the shared checkout) goes too, once `origin/<base>` contains it;
  an unmerged one stays.
  **Talking to a running agent:** comment on its issue. Each tick, baton queues new comments in `state/inbox/<KEY>`
  and logs `tell <KEY> <n> comment`. The main worker's `PostToolUse` (or `PreInvocation` for `agy`) hook delivers queued comments after a tool call or before a model invocation.
  Its `Stop` hook can keep the turn open to handle a comment. Claude Code loads these hooks with `--settings`;
  for Codex and Antigravity CLI, install or trust the hooks as described under *Choosing Claude Code, Codex, or Antigravity CLI*. A worker reads comments
  made between runs when it starts. Codex and `agy` workers also get a reminder to check the issue before hand-off or closure. All agents share one tracker
  user, so a run's own comments are told apart by a mark: baton's `lific` wrapper appends `<!-- baton <KEY> run <n> -->`
  (`$BATON_RUN`) to the content of every `comment add` of the run. A comment by the agent of another issue (or an earlier
  run of this one) reaches the run like a person's.
  `in_review` waits for a review, not for an agent: baton leaves it alone and keeps its footprint reserved. While an issue runs
  its run log in the tracker shows, a tick behind, what the agent is doing.
- **Hand-offs:** the issue's `agent` property names the agent that holds it. baton sets it when it starts the issue;
  an agent passes the issue on with `lific issue update <KEY> --set agent=<name>` when the repo's rules say so, and the
  next run is that agent's (a new session in the same worktree).
- **Joint delivery:** when already scoped issues in one project genuinely need joint verification or landing, one worker
  can coordinate their fixes without a human choosing an order. It records the shared plan and ownership on the issues,
  coordinates with any existing worker before touching its work, keeps footprints and dependency links accurate without
  circular blockers, and verifies the combined candidate through the project's required gate. The project's handoff,
  land queue and human review rules still apply; related issues close only when their fixes land. Independent and
  cross-project dependencies remain in place. This is worker guidance; scheduling and merge rules do not change.
- **Consultations** let `worker`, `worker-focused` or `worker-heavy` ask the `advisor` profile one consequential technical question. The worker
  posts a brief with the decision, constraints, options, evidence and relevant paths, then sets `advisor-request`
  to the brief's Lific comment ID and ends its turn. Baton gives the advisor that brief in a separate session in the same
  worktree. The advisor checks relevant code and posts a recommendation. Baton clears the request and resumes the
  requesting worker's saved session. The issue stays with that worker and keeps its wave slot and footprint during the consultation.
  Regular hard gates still apply. If the advisor runs out of attempts, Baton records the failure and returns to the
  worker. The orchestrator can assign regular agents. The advisor runs only on a worker's consultation request.
- **Herdr mode** (`"herdr": true` in `config.json`): every issue that runs gets a tab in a [Herdr](https://herdr.dev)
  workspace with the detailed live view of its agent (`node watch.mjs <KEY>`): what it says, every tool call and skill,
  the head of every result. The agent itself runs headless as always; to tell it something, comment on the issue.
- **Land queue** (a project's `land`): an agent does not merge its own branch. It pushes it, names it in the issue's
  `branch` property and hands the issue over: `in_review` with the label `land` (`landLabel`). baton groups ready
  branches into batches, runs the landing gate once on the whole batch and pushes it; a red batch is
  bisected, and the branch that turns it red goes back to its agent (`active` again, with the gate's output in a
  `Bridge:` comment), while the branches before it land. Details under *Adding a project*.
- **Fresh start:** label `fresh` on an issue = its next run starts with a new session and a new worktree (baton drops both, stops the worktree's processes as on close, and removes the label; unpushed work in the old worktree is lost).

## Run
1. Lific: put the binary at `bin/lific` (it must be built from `master` of the fork, GeTechG/lific: `in_review` status, issue properties,
   run log, `issue update --add-label/--remove-label`, `issue link` defaulting to `blocks` — none of it is upstream), `bin/lific init` (config, database, your admin account, a user service on
   `:3456`). Create one project per repo (its name = the key in `config.json`), the labels `needs-human` and `fresh` in each (and `land` in a project with a land queue), and two bot users with an API key each
   (`lific user create --bot`, `lific member add --all … --role maintainer`, `lific key create`): one for baton, one for the agents.
2. `.env` (gitignored): `LIFIC_API_KEY=` baton's key, `AGENT_LIFIC_API_KEY=` the agents' key, `AGENT_GH_TOKEN=` the
   GitHub token agents push with. Every `AGENT_X` reaches the agent processes as `X`; baton itself uses the machine's `gh` login.
   An agent's `PATH` starts with baton's `lific` wrapper (the HTTP backend, comments marked with the run), `baton-check`,
   `baton-context` and its worktree's `node_modules/.bin`.
   its env has `BATON_ISSUE` (its issue key) and `BATON_RUN`.
3. Write `config.json` (gitignored):
   ```json
   {
     "lific": { "bin": "bin/lific", "url": "http://127.0.0.1:3456" },
     "projects": {
       "<Lific project name>": { "repo": "owner/repo", "base": "main", "path": "/abs/path/to/your/checkout" }
     }
   }
   ```
   Optional: `provider`, `orchestrator`, `agents`, `maxWave`, `maxRuns`, `waveRetrySec`, `stateDir`, `tickSec`, `humanLabel`, `freshLabel`, `landLabel`, `notify.ntfy` (topic URL), `agent.user`, `agent.cmd`, `memory`,
   `herdr` (`true`, or `{ "workspace": "baton-agents" }`: the label of the workspace the tabs go to, in the default Herdr session, which must be running).
4. `scripts/up.sh` (or, with `.env` exported, `npm start` / `node baton.mjs --once` for one tick). State and `bridge.log` go to `state/`.

`scripts/`: `up.sh` (starts the tracker if it is down, then the baton loop, idempotent), `down.sh` (`--all` also kills the agent
runs) and `status.sh`.

Once set up, the whole thing (Lific + baton) starts and stops like this:

```sh
scripts/up.sh               # starts the tracker service if it is down (UI on :3456), then the baton loop
scripts/status.sh           # tracker / baton / running agents / last log lines
node watch.mjs              # live view of the agents

scripts/down.sh             # stop baton (agents finish their run); --all kills them too
bin/lific service stop      # stop the tracker (it returns on reboot)
```

baton does not survive a reboot: run `scripts/up.sh` again. After `git pull`: `scripts/down.sh && scripts/up.sh`.

## Handling findings during a worker run

When implementation or review uncovers a problem, first check whether it belongs to the current fix.
The same guidance applies on resume.

- **Fix it here.** Keep regressions introduced or worsened by the branch in the issue. Include small related
  fixes, tests, diagnostics and documentation when they serve the same goal without materially increasing
  scope or risk. This includes pre-existing cases. Follow the footprint policy for any missing paths.
  Mention the fixes in the hand-off comment.
- **Comment only.** Record optional ideas, minor unrelated observations and unconfirmed suspicions in
  the issue comment. Investigate anything that could prevent safe delivery before hand-off.
- **Track separate work.** Open or reuse an issue for a significant independent defect you confirmed,
  a fix that requires substantially broader work or a dependency in another project. Group symptoms of
  the same cause together. Explain why the work needs a separate issue and link it from the original.
  If safe delivery depends on it, make it a blocker.

For example, if two reads in the same recovery path need the same file check, cover both in one fix.
If the second read requires a new platform dependency, explain that constraint in a follow-up.
After a clean review, report independent pre-existing defects separately. Reopen the branch for regressions, missed
requirements or unsafe delivery. When the same cause survives two fixes, consult the advisor if available.
Project review requirements still apply. Filing an issue cannot clear a review finding.

### Reporting a defect from a worker

Search the project with `lific search --project <PREFIX> <failing check or symptom>`. Review likely open matches and
add new reproduction steps or test cases to the matching issue. For a new defect, use the worker's `lific` wrapper.

```sh
lific issue report --project APP --signature snap-configure-closes-without-dialog \
  --title 'Диалог настройки привязки не открывается' \
  --description 'Откройте Snap, выберите Configure snap и нажмите Enter. Меню закрывается, а диалог не появляется.' \
  --footprint editor/src/ --json
```

Build the lowercase signature from the failing operation and symptom. Use the same signature for reports on different
commits or in different languages. The wrapper uses Linux `flock` to serialize the open-issue lookup and creation across
workers of one baton instance. It creates a `todo` or comments on the existing issue with that signature in the project.
Use the returned issue identifier in follow-ups and blocker links. JSON output includes `reused`. Multiple exact matches
are reported for review. General work items still use `lific issue create`.

## Adding a project
One entry in `config.json` `projects`, keyed by the Lific project name: `repo` and `base` (any branch; where the
footprint tree and `AGENTS.md` are read from and what issue worktrees start at), and optionally `path` (your local
checkout of the repo — issue worktrees are made from it; without it baton keeps its own clone under `state/src/`),
`worktrees` (where they go; default `<path>.wt`), `footprintHint`, `sharedPaths`, `overlap`, `setup`, `instructions`, `land` and `milestone`.
baton's Lific user must be a member of the project (`lific member add --project <PREFIX> --user <baton's user> --role maintainer`):
Lific hides a project from a non-member, and its issues from every `blocked_by`, so a blocker there would not hold the
issue that waits on it. A configured project baton does not see is in `bridge.log` as `unseen <name>`.

`sharedPaths` lists paths nearly every issue names but writes only its own piece of (its own folder under them, its own
line in a shared file), so a rebase merges the edits, e.g. `["openspec/", "docs/tech-debt.md"]`. When footprints are
compared, a path in the list or under it does not count on either side. A footprint of only shared paths overlaps
nothing. An empty footprint overlaps everything.

When an issue has no `footprint`, baton estimates it before offering the issue to the orchestrator. For work entirely
under `sharedPaths`, the estimator is asked to list the actual paths even if `footprintHint` normally excludes them.
If the estimate yields no paths, baton skips the write. An empty estimate, a failed tree lookup or model call, or a
failed write to Lific leaves that issue out of the current tick. Baton logs `footprint <KEY> failed <reason>` in
`bridge.log` and continues filling the wave. It retries once per tick when the issue is eligible and in reach of
the offer window. Setting `footprint` on the issue bypasses estimation.

`overlap: true` drops the footprint gate for the project: issues whose footprints overlap may be in work at once, and
the merge conflicts are the agents' to resolve (meant for a project with `land`). Footprints are still estimated and
compared: the orchestrator sees, next to a waiting issue's footprint, the issues in work or waiting it overlaps
(`footprint: src/a.js (overlaps APP-3)`), and can fill spare slots with those tasks if they are logically independent.

`setup` is a shell command baton runs in an issue's worktree right after creating it, before the agent starts (so also
after the `fresh` label; not on later runs in the kept worktree): what the repo needs before a session and its MCP
servers come up, e.g. a toolchain, an LSP config, submodules. Its cwd is the worktree; `BATON_SOURCE` is the project's
local checkout the worktree hangs off, `BATON_ISSUE` the issue key. If it fails, no agent starts: the worktree is
removed, the issue gets `needs-human` and a comment with the tail of the command's output (also a `setup failed` line
in `bridge.log`), and is parked; remove the label to try again. It runs inside baton's tick, so keep it short.

`instructions` is text for the agents of this project only: baton appends it to an agent's first prompt on the issue
as a paragraph headed `Project guidance:`. The agents' own instructions stay project-independent.

`land` turns on the merge queue for the project. The landing gate (say 15 minutes of the whole machine) then runs once per
batch instead of once per issue, plus again after every rebase onto a base another issue has just moved; and agents
never wait for it.
```json
"land": { "cmd": "tools/check release --merge-gate", "max": 5, "timeoutSec": 3600, "holdSec": 300,
          "mergePreflight": true, "preflight": "tools/check release --merge-gate --stage=\"size budgets\"",
          "failed": "^FAIL: (.+)$", "bisect": "tools/check release --merge-gate --stage=\"$BATON_STAGE\"" }
```
An issue is ready to land when it is `in_review`, has the label `land` (`landLabel`; create it in the project), no
`needs-human` and no blocker that is not `done` (a blocker in the queue lands first, the issue in the batch after it;
`bridge.log`: `land <KEY> waits for <blockers>`), its `branch` property names a branch on origin, and the agent run that handed it over has ended (its `Stop` hooks, a review gate, may still commit; `bridge.log`: `land <KEY> waits for its run to end`); what has to happen before that (a review, human QA)
is the repo's rules.

Baton takes ready issues in three groups, preserving board order within each group.

1. Issues a maintainer marked with the optional `land-first` label.
2. Defect reports (a nonblank `defect-signature` property) that directly block at least one other issue in the
   scheduler's open set (`todo`, `active` or `in_review`, including other configured projects).
3. All other ready issues.

Create `land-first` in Lific if needed, then use `lific issue update <KEY> --add-label land-first` or
`--remove-label land-first`. This affects the next selection only. Every readiness check, the batch cap and the
gate still apply. The label stays until removed. Use a native blocker for a required order, for example
`lific issue link <FIX> <DEPENDENT>`. Only a blocker makes the dependent wait for the fix to land.

With `mergePreflight`, baton checks **all** ready branches outside the running batch in landing order, including
those beyond `max`. It uses the batch fetch to check the remaining queue before the gate. While holding or
running a batch it fetches to private refs in the
background on a queue change and every minute while issues wait. A fetch has 15 seconds. After a failure baton
retries after 10 seconds, then every minute. A failed fetch cannot send work back to an agent. The check
compares each branch with the current base and the ordered candidates, including the possible landing prefixes of a
running batch. If a branch conflicts with the base and every candidate prefix, it goes back to its agent immediately.
A conflict with only a candidate prefix is logged and rechecked when the batch is built. The actual batch always runs
normal Git merges. This option requires `git merge-tree --write-tree --name-only`.

While no batch of the project is in work, baton takes the ready issues; with `holdSec`, only once the oldest of
them has waited that long (seconds, counted from when baton first saw it ready, a gate it waited out included) while
another issue of the project is `active`, so a branch handed over a minute later shares the gate (none `active`, or
`max` ready: no wait; `bridge.log` says `land <KEY> hold`). It takes them (landing order, at most `max`,
default 5), merges their branches one after another onto `origin/<base>` in a clean worktree `<worktrees>/_land`
(`git merge --no-ff`, subject `Merge <branch> (<KEY>)`, so the milestone's bisect finds the issue) and runs `cmd` there,
detached like the milestone, after the project's `setup`, under `timeout timeoutSec` (default 2400). An optional
`preflight` command runs first on the same tree, under the same timeout. Use a short check that can reject a candidate.
When it passes, the full `cmd` runs, including any stages it already selects. When the batch fails preflight, bisection
uses the full command on any prefix that passes preflight. The gate sees the batch as one
change against `origin/<base>`.

During each gate and bisect probe, baton checks the remote base about once per minute, even with no waiting
branches or with `mergePreflight` off. If it moves, baton discards the obsolete result and rebuilds from the
current queue and new base with a full gate. On Linux it stops the old gate early if its PID still belongs to
the land worktree. Otherwise it waits for it to exit. Before acting on any result baton checks the remote base
again. If unreachable, it keeps the result pending and retries after 10 seconds, then every minute.
A rejected plain push also leaves the batch queued, including any branch under suspicion during bisection.

On green, baton pushes the merged commit to `<base>`, sets each issue `done` with a comment,
and deletes its branch on origin (`bridge.log`: `land <project> branch kept <branch>` if that fails). When such an issue's worktree is then cleaned up and holds commits past the branch tip that landed (made after the hand-off), baton does not drop them with it: the issue is `active` again with a `Bridge:` comment asking to push them and hand it over again (`bridge.log`: `land <KEY> reopened`). Red: the batch's prefixes (the base plus its first k branches) are bisected, each with
the full `cmd`, so at most 1 + log2(n) gate runs. With `failed` and `bisect` set (as for the milestone), a red batch
whose output names its red stages (`failed`: a regex, capture group 1 = a stage's label, one per line) is bisected on
those stages: each later prefix runs `preflight` if set, then `bisect` once per red stage, `BATON_STAGE` set, and is
green when every command exits 0 (`bridge.log`: `land <KEY> gate … stages <labels>`). The green prefix then lands without a full gate of its
own: its other stages were green on the whole batch, and what that misses the milestone catches. A red batch that
names no stage (a timeout, a failed `setup`) is bisected with the full `cmd`. The longest green prefix lands as above, the branch that turns it red goes
back to its agent: the issue is `active` again (its footprint stays reserved; this may take the wave past `maxWave` for a while), loses the label, and gets a `Bridge:`
comment with the gate's output; the branches after it wait for the next batch. A branch that is missing on origin or
does not merge cleanly onto the base goes back at once, the same way; one that merges onto the base alone but not onto
the batch's branches before it waits for the next batch instead (`bridge.log`: `land <KEY> next batch`): by then they
are on the base, and if it still does not merge, it goes back to its agent, who rebases onto them. An issue waiting in
the queue holds no agent and no slot, but keeps its footprint reserved until it lands. The milestone waits while a
batch runs or an issue waits to land. Logs and state: `state/lands/`, `state/lands.json`; `bridge.log` has a
`land <KEY> hold|merge preflight|gate|green|red|landed|back|next batch|push failed|reopened` line for each step.

`milestone` is the gate of the merged tree, for a repo whose per-issue gate leaves some stages to it. It waits until
the `todo` and `active` queues are empty across all projects managed by baton. Any issue in either status holds the check,
including issues with open blockers, a human assignee, or `needs-human`. The check runs when `origin/<base>` has moved
past the last green commit (`tag` if set, which the command itself moves on green, else the last commit baton saw green)
and the land queue has merged something since the last milestone (a `Merge <branch> (<KEY>)` commit after the last tried
commit, else the green one).
```json
"milestone": { "cmd": "make milestone", "tag": "milestone-green", "failed": "^FAIL: (.+)$",
               "bisect": "git bisect start \"$BATON_BAD\" \"$BATON_GOOD\" && git bisect run make stage STAGE=\"$BATON_STAGE\"",
               "timeoutSec": 2400 }
```
It runs detached (the tick goes on; waves are not held) in a clean worktree `<worktrees>/_milestone` at that commit,
after the project's `setup`, under `timeout timeoutSec` (default 2400). On a red exit, `failed` (a regex, capture group 1
= the label of a red stage, one per line of the output) names the red stages; for each, baton runs `bisect` in the same
worktree with the same time limit and `BATON_STAGE` (the stage), `BATON_BAD` (the red commit) and `BATON_GOOD` (the last
green one) set, reads the culprit from git bisect's own line `<sha> is the first bad commit`, and files one `todo` issue
in the project: the stage, the first bad commit, the issue its subject names, the stage's part of the output (from its
first mention to its next) and the log paths. No `bisect`, or no green commit yet: the issues have no culprit. A red exit
that names no stage (a timeout is exit 124, a failed `setup`) files one issue with the tail of the output and
`needs-human`. A commit is tried once; the next milestone waits until the base moves again and every issue the last red
one filed is closed. Logs and state: `state/milestones/`, `state/milestones.json`;
`bridge.log` has a `milestone <KEY> run|red|green|bisect|filed` line for each step.

## Choosing Claude Code, Codex, or Antigravity CLI

Claude Code is the default. To use Codex or Antigravity CLI (`agy`) for the bundled worker, wave selection and footprint estimates, install the
selected CLI, authenticate it as the OS user that runs baton, and add this top-level entry to `config.json`:

```json
"provider": "codex"
```

(or `"provider": "agy"`).

To mix providers by role in `config.json`, set `"provider"` to an object keyed by `orchestrator`, `advisor` and `worker` (and optionally specific agent or variant names such as `worker-focused` or `worker-heavy`, plus `default` as a fallback instead of `"claude"`):

```json
"provider": {
  "orchestrator": "agy",
  "advisor": "claude",
  "worker": "codex"
}
```

Worker variants (`worker-focused`, `worker-heavy`) and custom issue agents inherit `"worker"` unless overridden by name in the `"provider"` object. You can also set `"provider": "codex"`, `"provider": "agy"`, or `"provider": "claude"` in an individual agent's JSON file (for example under `local/agents/`); a profile's own `"provider"` takes precedence over `config.json`.
The orchestrator's provider handles both wave selection and footprint estimation. Local profiles can specify `model`
as a model name for the selected provider, or as an object keyed by provider. Check any local profiles with a fixed
model name when switching providers. Set `claudeEffort`, `codexEffort` or `agyEffort` in each agent's JSON profile to choose its reasoning effort
(for `agy`, use `agyEffort` only with a base model ID). Run `agy models` as the worker's OS user and use the ID from
the first column for `model`. The bundled worker uses `gemini-4-hydrogen-high`, which already sets the effort.

| Profile | Claude Code | Codex | Antigravity CLI |
| --- | --- | --- | --- |
| `worker` | Sonnet 5.5 Medium | GPT-6.1 Terra Medium | Gemini 4 Hydrogen High |
| `worker-focused` | Sonnet 5.5 High | GPT-6.1 Terra High | Gemini 4 Neon Medium |
| `worker-heavy` | Opus 5.5 Medium | GPT-6.2 Sol Medium | Gemini 4 Neon High |
| `orchestrator` | Sonnet 5.5 | GPT-6.2 Sol Medium | Gemini 4 Neon Medium |
| `advisor` | Opus 5.5 High | GPT-6.3 Astra High | Gemini 4 Neon XHigh |

Use `worker` for routine changes, `worker-focused` for involved work with a known subsystem and a focused check, and
`worker-heavy` from the start for filesystem security, transactional writes and rollback, races, risky migrations
or coordinated changes across subsystems or platforms, even when a focused test exists. The orchestrator follows
project rules and is guided to keep a parked worker's assignment. A worker that gets stuck after a focused attempt can hand
its issue to the available `worker-heavy` profile when the project rules allow it. It records the evidence and next step on
the issue so the new session can continue in the same worktree, including when the profiles use different providers.

Both worker variants inherit the base worker's instructions and provider. Customize a variant in a local `worker` profile
or add a full profile under `local/agents/`. For instance, set a variant's `provider` to route heavy work to another CLI,
or override models that your account does not offer. The bundled Claude profiles use Claude Code 2.1.284 or later.
Codex runs use Standard speed. Each worker sets its own model and effort as the default for its Codex subagents, and
custom Codex agent definitions can override those defaults.

Claude workers use `agent.cmd` and Claude's session and hook flags. Codex workers use `codex exec --approve-for-me --trust --json`
in the issue worktree. On new and resumed runs, `--trust` saves project trust and enables its `.codex/config.toml`
and MCP servers, including MCP commands outside the sandbox. Codex refuses `--trust` for an explicitly untrusted project.
Baton records the thread ID emitted by Codex and passes it to `exec resume` on the next run.
Antigravity CLI workers use `agy --dangerously-skip-permissions --output-format stream-json --disable-slash-commands`
(override the command prefix with `agent.agyCmd`, default `["agy", "--dangerously-skip-permissions"]`); baton records
the `conversation_id` emitted by `init` and passes it to `--conversation` on the next run.
A transient startup failure keeps the saved thread or conversation ID for the next attempt. A missing session, hand-off, provider switch or fresh start opens a new session. A worker returning from a consultation resumes its saved session when available. Every CLI writes to `state/logs/<KEY>.log`;
`node watch.mjs <KEY>` and the tracker show their messages, tool calls (including Codex subagent calls and `agy` steps), declined commands and failed patches.

For live comments in Codex, after baton starts, run `state/bin/review-codex-hooks` as the worker's OS user with the same
`CODEX_HOME` (use your `stateDir` if customized). Open `/hooks`, trust the two `baton-inbox.cjs codex` handlers
for `PostToolUse` and `Stop`, then exit. The launcher supplies the same hook definitions as new and resumed
workers. Codex remembers that choice across issue worktrees and asks again if the definitions change.
For live comments in Antigravity CLI, after baton starts, run `state/bin/install-agy-hooks` as the worker's OS user
to install the generated `state/agy-inbox` plugin (`agy plugin install state/agy-inbox`), which registers `PreInvocation` and `Stop` hooks calling `baton-inbox.cjs agy`.
Until hooks are trusted/installed, workers still read the issue at startup and are prompted to check it before hand-off.

`agent.codexCmd` can override the Codex worker command prefix (default `["codex", "exec", "--approve-for-me"]`).
Baton adds `--trust` to a custom prefix too, unless it already contains `--trust` or the incompatible `--ignore-user-config` flag.
Use a CLI that supports the flags above, including `--effort` for Codex workers and planning calls, and a worker
permission policy that allows the project's Git operations and access to the Lific server. For scheduling calls baton
uses `codex` from PATH in a temporary directory with `--ephemeral --sandbox read-only --ignore-user-config` (or `agy`
with `--input-format text --output-format text --disable-slash-commands --print-timeout 120s` and strict tool-denying
`--settings`). Both send the prompt on stdin and read the final answer on stdout.
Codex may print a notice about reading stdin. Baton closes the planning pipe after sending the prompt, and worker
stdin is already at EOF.
Nothing project-specific lives in this repo: `config.json`, `.env` and `local/` are gitignored.

## Keeping worker context focused

Use `baton-check timeout 1200 npm test` for a noisy check. The wrapper saves both output streams in a private log under
the OS temporary directory, prints the path and a bounded excerpt, and returns the check's exit status. It works with
any command and arguments. Put `timeout` inside `baton-check` so the wrapper can report the timed-out check's exit
status and output. Use `rg -n -m 8 -M 320 --max-columns-preview 'pattern' <log>` and focused line ranges to inspect failures. Project checks and
their pass criteria still apply.

For `baton-check [--wait-memory] timeout 600 tools/check changed` and other `tools/check` arguments, the wrapper
can recognize a timeout in the initial test slot queue. It checks that the deadline elapsed, the exit status is 124
and the full log shows the `test slots:` announcement followed only by `waiting for test slots: N/M free, need K`
reports. It checks logs up to 1 MiB. A stage that started, a test failure, an exit code alone or a tracker comment
cannot trigger a retry. The wrapper records the check and log path in a private file for the current worker run.
Separate checks can wait in parallel. A later result for the same check replaces its earlier wait.

When the wrapper prints `baton-check: test slot retry recorded`, save a checkpoint and end the turn with the issue
still active. Keep the index and working tree intact. Leave the project queue enabled and leave `needs-human` off
for this wait. Baton saves the retry in `state/runs.json` and releases the worker slot. After five minutes and
once a slot is free, it resumes the same worker in the same worktree and session with the previous log paths.
The prompt asks the worker to retry each unfinished command through the normal queue with twice the timeout,
up to one hour (a longer original timeout is kept), then continue the issue. Each confirmed wait is exempt from
`maxRuns`. Manual stops, `gate:spec`, human QA, blockers and hand-offs keep their usual effect.

Use `baton-check --wait-memory timeout 1200 haxe build.hxml` for a Haxe build, or pass another memory-intensive command.
Before starting the command, the wrapper checks Linux `MemAvailable` and swap usage from `/proc/meminfo`. It waits when
available RAM is below 10% of total RAM, or when it is below 20% and swap is at least 90% used. It reports the reason,
checks again every five seconds, and starts the command as soon as the readings permit it. The command's `timeout`
starts after this wait. If the initial readings are unavailable, the wrapper reports that and starts the command.
Once waiting, it requires a valid reading to start.

To tune the thresholds for flagged checks, set any of these percentage values in `config.json`:

```json
"memory": { "minRamPct": 10, "highSwapMinRamPct": 20, "highSwapUsedPct": 90 }
```

Use the project's code navigation rules first. Group known lookups and read nearby relevant ranges in one tool call
where those rules allow it. With Serena, use symbol locations or an outline to locate a group of methods, and use
symbol lookups for exact bodies and references. Run focused checks during implementation and the project's required
checks at hand-off. After a land-gate failure, start with the named stage and its saved output.

For long work, replace the issue's checkpoint after a phase of investigation or implementation and before a consultation
or hand-off. `baton-context save` takes Markdown on stdin, up to 6,000 bytes. Include the objective, findings with paths
and symbols, failed approaches worth remembering, changed files, the last verification and its log path, and the next step.
After context compaction, use `baton-context show` to recover those findings before searching again.

Baton stores the checkpoint in `state/context/issue-<KEY>/checkpoint.md`, outside the source worktree. The worker CLI
gets that issue directory as an additional workspace directory. Baton includes the saved note when starting or resuming
a worker, including after a hand-off. Closure and the `fresh` label clear the checkpoint with the worktree.

The bundled workers request a 200,000-token auto-compaction window in Claude Code. In Codex, the thresholds are
160,000 tokens for `worker`, 200,000 for `worker-focused`, and 240,000 for `worker-heavy`.
Antigravity uses its built-in automatic compaction. On Codex, `codexToolOutputTokens` also caps stored tool output at 4,000
tokens per result. Set `compactTokens` to a number or a map keyed by provider in a local profile to adjust the supported
CLI limits. Omit it to use CLI defaults. Existing `codexCompactTokens` settings still work for Codex.

## Issue timing

Run `node timing.mjs` for all recorded issues or `node timing.mjs APP-1` for one. The report shows completed
intervals in seconds from the first observed launch. It needs no tracker access. Recording begins after updating
and restarting Baton. It cannot reconstruct old runs or time before assignment.

- `review` measures independent reviewer commands. Where compatible with the project's review rules, prefix the
  existing command with `baton-check --review`, for example `baton-check --review timeout 600 reviewer ...`.
  This mode passes the standard streams through and returns the command's status. Keep existing timeouts, redirections
  and required review steps. The separate `advisor` column covers consultations.
- `tests` covers other completed `baton-check` commands, including builds and checks. `wait` measures the wrapper's
  memory waits and confirmed initial test-slot timeouts. Queue time inside successful checks remains in `tests`.
- `land` counts time after a run ends while the issue is observed in `in_review` with the land label. This includes
  blockers, queueing and the batch gate. `idle` covers other gaps between runs or before cleanup, including retries.
- `implementationEstimate` is the remaining worker time. It includes investigation, model latency, unwrapped or
  interrupted commands and any missing timing records. A zero means no time observed in that category. Baton sees
  exits and tracker changes on a tick, so polling delays and downtime can affect estimates.

Each issue's `total` counts overlapping intervals once, preferring review over checks and checks over waits.
Parallel issues can share a gate, so adding their times overstates machine time. The scheduler saves only issue keys,
phase names and millisecond timestamps in `state/issue-timing.jsonl`. Timing has no bearing on check results or scheduling.

## Measuring Codex usage

Baton writes `state/codex-usage.jsonl` as new Codex calls finish. The log includes worker and advisor runs, wave selection
and footprint estimates. Each call records its role, model, reasoning effort, timestamps and any token totals the CLI
reports. For a resumed thread, Baton subtracts its previous token total from the cumulative total reported by Codex.
An interrupted call or a resume without a baseline can have missing token totals. The log records metadata without
saving prompts or answers.

Every 15 minutes the scheduler samples the main weekly Codex quota through `account/rateLimits/read` in a separate
process. It uses the workers' CLI environment when the team has a Codex worker or advisor and the scheduler's environment
when only planning uses Codex. If the account returns a weekly window, Baton records the used percentage and reset time.
Sampling needs a working Codex CLI and ChatGPT login. A sampling error leaves scheduling and token logging available.

Run `node usage.mjs` to see the latest observed reset window, the change in the account's weekly percentage, and tokens
by role and model. The report also corrects older cumulative records using the original issue logs when it can match
them. When there are no quota snapshots, the report shows calls from the last seven days. Reasoning tokens
are included in output tokens. The weekly percentage covers the account's shared Work and Codex usage. Calls outside
Baton contribute to that percentage, and any separate Codex logins used for planning may have their own quota.

## Agent skill
`skills/baton/SKILL.md` tells any coding agent (Claude Code, Codex, opencode, …) that a repo is run by baton + Lific
and what not to do by hand. Install: `npx skills add GeTechG/baton` (add `-g` for all your projects).

## Tests
- `node land-status.mjs` reads the latest local snapshot for every land queue. It shows the batch or bisect
  prefix, elapsed seconds, last reported log step, log path, pending branches in selection order, priority,
  blockers and merge preflight warnings. A log step may already have finished, especially in parallel gates.
  This command needs no tracker login and runs no Git commands. Older snapshots lack the queue and start time.
- `node watch.mjs` — live view of what every running agent is doing (run it in a spare terminal pane).
  `node watch.mjs <KEY>` shows one issue from the start of its log. Both show the model and configured reasoning effort
  for active runs when available and on each new run that names a model.
- `npm test` — pure logic (footprints, gates, run decisions, wave parsing, land queue and milestone decisions).
