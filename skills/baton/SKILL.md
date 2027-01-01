---
name: baton
description: Context for repos whose work is scheduled by baton (a scheduler and agent runner) on top of Lific (a local issue tracker). Use when the project mentions baton or Lific, when you see issue keys like `ABC-7`, and before filing or picking up a task or changing an issue's status, assignee, labels, `footprint`, `agent` or blockers.
---

# baton + Lific

This project is not driven by hand. Two systems own the flow of work:

- **Lific** (https://github.com/VoidNullable/lific, self-hosted, one binary) — the issue tracker: projects (one per
  repo), issues, labels, properties, "blocked by" links, comments. UI: `http://localhost:3456`. CLI: `lific`.
- **baton** (https://github.com/GeTechG/baton) — a small scheduler on top of Lific. It decides **when** each issue
  runs and **which agent** takes it, and runs that agent in a per-issue git worktree of the maintainer's checkout.
  Nothing else: how a change reaches the base branch (push, PR, CI, review) is the repo's own process, unless the
  project has a land queue: then the agent hands its pushed branch to baton, which merges, gates and pushes it.

If baton started you on an issue, your agent instructions are the authority for the workflow; this skill only explains
the system around them. If you are in an interactive session in such a repo, the rules below are what keep you from
fighting the scheduler.

## Who does what

| Step | Owner |
|---|---|
| File an issue (`todo`, or `backlog` if it is not ready) | human, or an agent that needs work done elsewhere |
| Move it to `active`, pick its agent, start the run | **baton only** |
| Hand the issue to another agent (`lific issue update <KEY> --set agent=<name>`) | the agent holding it, when the repo's `AGENTS.md` says so |
| Implement, deliver the way the repo's `AGENTS.md` says, set `done` | the agent |
| With a land queue: merge, run the landing gate, push, set `done` (or send the issue back) | **baton** |

## Rules

- When a run prompt identifies a base revision of `AGENTS.md`, read it with the supplied `git show`
  command unless you already have that blob. Use its current workflow for decisions, review and escalation
  across sessions. Keep package rules, explicit maintainer directions, permissions and human gates. Leave
  the worktree and any in-progress merge intact when checking instructions.
- Write project and agent instructions in English. Write new Lific issue titles and descriptions in Russian, including
  follow-up issues and defect reports. Preserve commands, identifiers, paths and quoted output as written.
- **Never set an issue `active` yourself.** File it as `todo`; baton starts it when it is ready. Handing on an issue you
  hold is fine: it stays in flight under its new agent.
- Keep the footprint accurate for the agreed task. Paths at or under the project's `sharedPaths` need no entry.
  With `overlap: true`, add other necessary paths before editing: read the current footprint, keep its other required
  entries and use `--set footprint=…`. Without overlap, request any missing non-shared paths before editing them.
  Post a comment explaining why, with a separate line `<!-- baton footprint request: path/a, path/b/ -->` containing the
  actual comma-separated repo-relative paths. Use `lific comment add --json` to get its ID, then
  `lific issue update <KEY> --set footprint-request=<COMMENT-ID>` and stop. Baton applies the expansion automatically and
  schedules the issue when the paths are available. Use the request property by itself for this workflow.
  Keep the requested paths within the agreed task.
- Don't touch an issue worktree (`<checkout>.wt/<KEY>`) that is not yours.
- When already scoped issues in the same project genuinely need joint verification or landing, one worker may coordinate
  their fixes without asking a human to choose an order. Record the shared plan and ownership on the related issues and
  coordinate with any existing worker before touching its work. Keep footprints and dependency links accurate and avoid
  circular blockers. Verify the combined candidate through the project's required gate, follow its handoff and land queue
  rules, and close related issues only when their fixes land. Preserve human review gates and independent or cross-project
  dependencies.
- Keep regressions introduced or worsened by your branch in this issue. Include small related fixes, tests,
  diagnostics and documentation that serve the same goal without materially increasing scope or risk, even
  for pre-existing problems. Follow the footprint rules for missing paths. Mention the fixes in your comment.
- Keep optional ideas, minor unrelated observations and unconfirmed suspicions in the issue comment only.
  Investigate risks to safe delivery before hand-off.
- Open or reuse a follow-up for a confirmed, significant independent problem, a fix requiring substantially
  broader work or a dependency in another project. Group symptoms with the same root cause. Name the source
  issue, explain why the work needs a separate issue and record the key on the source issue. File new work as
  `todo` in the owning project. Link it as a blocker if safe delivery depends on it. Never start it by hand.
  If the project is missing, comment and add `needs-human`. Never create a project yourself. Baton cannot see it.
- After a clean review, report independent pre-existing defects separately. Keep regressions, missing requirements
  and unsafe changes in scope. Consult the advisor if available when the same cause survives two fixes.
- **Land queue** (when the repo's `AGENTS.md` says baton lands changes): do not merge into the base branch yourself.
  Push the branch, `lific issue update <KEY> --set branch=<branch>`, then `--status in_review --add-label land`, and stop.
  Leave the optional `land-first` label to maintainers. Use native blockers for required dependencies. Baton prioritizes
  marked issues, then defect reports that block open work, preserving board order within each group.
  Baton groups ready branches into batches (a branch whose issue has a blocker not yet `done` waits
  for it, so hand over even while one is open), runs the landing gate once and pushes; you need not
  rebase onto a base that moved. If the batch is red because of your branch, or it does not merge onto the base, the
  issue comes back `active` with the check's output in a `Bridge:` comment, sometimes while another batch is still
  running: fix it (a conflict: merge or rebase onto
  `origin/<base>` and resolve it) in the same issue, push, hand it over again. Hand over only after every review and
  check; a commit made after the hand-off (a review hook at the end of the turn) is pushed and handed over again. baton
  lands a branch only once the run that handed it over has ended, and reopens the issue if its worktree then holds
  commits past what landed. A failure
  found after landing (the milestone) is a new issue.
- An issue that asks for a review is done when the review comes back clean: its findings are fixed in the same issue
  and the review is run again, not filed as new issues. Write "read-only" in the issue if you want only the report.
- A `worker`, `worker-focused` or `worker-heavy` can request a focused `advisor` consultation for a consequential decision within the agreed task. Post
  one question with the options, constraints, evidence and relevant files using `lific comment add <KEY> --json --content=...`.
  Set `lific issue update <KEY> --set advisor-request=<COMMENT-ID>` using the new comment's ID, then end the turn.
  The advisor uses the brief and relevant code in the same worktree, posts a recommendation with the marker from its
  run prompt, and ends its turn. Baton clears the request and resumes the worker, which implements and delivers the issue.
- A `worker` or `worker-focused` can hand the issue to `worker-heavy` when the run prompt offers that profile, the project rules allow it,
  and a focused attempt leaves difficult diagnosis or implementation blocked. Leave a short Lific comment with the worktree
  state, evidence, last verification command and result, log path and next step. Set `agent=worker-heavy` on the same
  issue and end the turn. The new worker starts a new session in the existing worktree.

## How an issue becomes ready

baton runs up to `maxWave` workers at once. An active issue waiting to retry a check keeps its footprint and releases
its worker slot. Whenever a slot is free, its orchestrator (one
model call) reads the waiting issues with people's latest comments on them, the agents' descriptions and each repo's `AGENTS.md`, and picks which issues start
now and which agent takes each. An issue can be picked only when all of these hold:

- its status is `todo` (`backlog` = not ready, a human moves it; `in_review` waits for a review, not an agent),
- every issue that blocks it is done (links work across projects),
- it has no `needs-human` label,
- it is not assigned to a person (`--assign human` or usernames keep an issue for people; unassigned is the agents'),
- its `footprint` does not overlap an issue of the same project that is `active` or `in_review` (path-prefix match),
  unless the project allows overlapping footprints,
- if it has not been started yet, it is among the first few such issues in the board's manual order (drag an issue up to
  have it considered sooner). Projects allowing overlap prefer disjoint footprints first and fill remaining
  places with overlapping work in board order.

So a new issue can start as soon as a slot comes free, and a clear title and description are what the orchestrator
orders work by. An issue the orchestrator passes over is not offered again until the issues change or a person
comments on it. When it decides an issue must wait for another one, it links that one as a blocker. Requests to compare
two open issues as possible duplicates or to resolve an obsolete or unclear issue receive `needs-human`. A `Bridge:`
comment explains each decision.

## Issue properties and labels

| Name | Kind | Meaning |
|---|---|---|
| `footprint` | property | Comma-separated paths the task will touch. Estimated by an LLM if missing; set it yourself when you know better. |
| `footprint-request` | property | Comment ID for an automatic footprint expansion. Baton clears it after processing. |
| `agent` | property | The agent that holds the issue. Set by baton; an agent names another one here to hand the issue on. |
| `advisor-request` | property | The worker's brief for one consultation, as a Lific comment ID. Baton clears it when the consultation ends. |
| blocked by | link | `lific issue link <BLOCKER> <BLOCKED>`: the blocked issue waits until the blocker is done. |
| `needs-human` | label | Parked for a human; baton will not run it and pings the human once. |
| `fresh` | label | Next run starts with a new session and a new worktree; baton removes the label. |
| `land` | label | With `in_review`: the branch is ready for baton's land queue. Removed when the issue comes back. |
| `land-first` | label | Optional maintainer priority at the next land selection. All gates still apply. |
| `branch` | property | The pushed branch the land queue merges. Set by the agent. |

Label names and the wave size are configurable in baton's `config.json`; the names above are the defaults.

## Talking to an agent at work

Comment on the issue with `lific comment add <KEY> --content=...`. Baton queues new comments for the running
worker. In Claude Code, in Codex with baton's hooks trusted, and in Antigravity CLI (`agy`) with baton's inbox plugin installed, the main agent sees the comment after a tool call, before the next model call,
or when it tries to finish its turn. If you see `New comment on <KEY> while you work`, read it before continuing.
Read comments made between runs at the start of the next run with `lific comment list <KEY> --limit 10`, paging with
`--offset` when needed to recover earlier instructions or decisions. Codex and `agy` workers should also check for new
comments before handing off or closing the issue. Your own comments get a hidden
`<!-- baton <KEY> run <n> -->` line from the `lific` wrapper; leave it be, you need not add it yourself.

## Keeping worker context focused

Where compatible with project rules, prefix independent reviewer commands with `baton-check --review` to measure
review time. It passes through standard input, output and errors. Keep the existing review procedure and timeouts.

Run noisy checks with `baton-check timeout 1200 npm test` or the project's equivalent. The wrapper prints the log path,
exit status and a short excerpt. For Haxe builds and other memory-intensive checks, use `baton-check --wait-memory`,
for example `baton-check --wait-memory timeout 1200 haxe build.hxml`, to wait for enough memory before the command starts.
Read targeted matches and surrounding lines from the saved log. Follow the project's
code lookup rules. Start from the footprint and named symbols, group known lookups, and read adjacent relevant ranges
together where the project allows it. For a landing failure, start with the stage named in the Bridge comment.

For a queued project check, use `baton-check --wait-memory timeout 600 tools/check changed` or the corresponding
`tools/check` arguments and time limit. If the wrapper prints `baton-check: test slot retry recorded`, save the
unfinished checks and log paths with `baton-context save`. Keep the worktree and index intact and end the turn
with the issue active. This is a valid run ending. Do not add `needs-human` for this wait or bypass the queue.
After at least five minutes, baton resumes the worker when a slot is free. Check the issue for new instructions,
run the pending checks with the bounded timeouts in the prompt and continue normally. A confirmed wait does
not count toward `maxRuns`. Treat exit 124 alone, timeouts after tests start and test failures normally.
Respect manual stops, `gate:spec` and human QA throughout.

For long work, use `baton-context save` with a short Markdown note on stdin after a phase of work and before a consultation
or hand-off. Record the objective, findings with file and symbol references, changed files, verification and log paths,
and the next step. Save replaces the note and accepts up to 6,000 bytes. After compaction, run `baton-context show`
before exploring the same area again. Baton includes the note when a worker starts or resumes for the same issue.
Include the essential evidence in the hand-off comment as well.

## Working with it

```sh
lific project list
lific issue get <KEY>; lific comment list <KEY>
lific issue create --project <PREFIX> --status todo --title=… --description=… --set footprint="src/foo/, test/foo.test.js"
lific issue link <BLOCKER-KEY> <KEY>                     # KEY waits for BLOCKER-KEY
lific issue update <KEY> --status done                   # delivered; unblocks what waits on it
lific issue update <KEY> --add-label needs-human         # park for a human
```

For a defect that needs separate work, search first with `lific search --project <PREFIX> <failing check or symptom>`.
Add new reproduction evidence to a confirmed open match. For a new defect inside a baton worker, use
`lific issue report --project <PREFIX> --signature <failure-slug> --title <TITLE> --description <DETAILS> --footprint <PATHS>`.
Choose the lowercase slug from the failing operation and observed symptom. Workers that submit the same signature in
the same project get one open issue. Use the returned issue key when linking dependencies or recording what you found.

Add `--json` for scripts. Against a running server pass `--backend http` with `LIFIC_URL` and `LIFIC_API_KEY` set
(agents started by baton get a `lific` on their PATH that already does).

To see what the system is doing: the issue's run log and `agent` in the tracker UI; in the baton checkout `node watch.mjs`
(live view of the agent runs), `state/bridge.log` (every wave / assign / run / park decision), `state/logs/<KEY>.log` (an
issue's raw agent output), `scripts/status.sh`.

When the user asks for work in such a repo, prefer filing a well-scoped `todo` issue with a `footprint` over doing a
large change directly on the base branch — unless they clearly want it done in this session.
