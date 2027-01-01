#!/usr/bin/env node
// Scheduler and agent runner between Lific (the tracker) and the repos its agents work in; everything project-specific
// is in config.json ($BATON_CONFIG). Humans file issues as `todo`. While fewer than cfg.maxWave issues are in work, the
// orchestrator (one model call) looks at the waiting issues and fills the free slots: which start now and which agent
// (agents/*.json) takes each; an issue it leaves out is not offered again until something changes, and it may fix the
// board (a blocker link, needs-human). baton alone moves an issue to `active`, gives it a git worktree off the project's local checkout and runs
// the agent there (one worktree per issue, one session per agent on it, kept until the issue closes; its `agent`
// property names who holds it and its run log shows what the agent does).
// Hard gates the orchestrator cannot override: backlog, native "blocked by" links, cfg.humanLabel, an assignment to a
// person, overlapping `footprint` (unless the project sets `overlap`). How a change reaches the base branch and who sets done is the repo's and the agent's business,
// unless the project has a land queue (cfg.projects.*.land): then baton merges, gates and pushes the branches agents hand over.
// ponytail: prefix-match footprints (minus a project's sharedPaths), 100 open issues per project and status, one
// `issue get` per open issue per tick, a run is "alive" while its pid exists (a reboot can recycle it), a worktree's
// processes are found in /proc (Linux only),
// one `comment list` per running and per refused issue per tick; the next tool or stop hook delivers queued comments.
// cfg.herdr: every issue that runs also gets a Herdr tab showing its live log (`node watch.mjs <KEY>`).
// cfg.projects.*.land: the merge queue; agents hand over finished branches, baton merges the ready ones in a batch, gates the
// batch once and pushes it, or bisects it and sends the branch that turns it red back to its agent.
// cfg.projects.*.milestone: once the todo and active queues are empty, the gate of a project's merged tree can run.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCheckRecords } from './scripts/check-log.mjs';
import { readCheckpoint } from './scripts/worker-context.mjs';
import { appendUsage, codexUsage, jsonLines } from './usage.mjs';
import { timingRecord } from './timing.mjs';
import { plain, say } from './watch.mjs';

// Relative paths in the config (lific.bin, stateDir, agents, path, worktrees) resolve against the baton checkout.
const ROOT = dirname(fileURLToPath(import.meta.url));
const CFG_FILE = process.env.BATON_CONFIG ?? resolve(ROOT, 'config.json');
const CFG = existsSync(CFG_FILE) ? JSON.parse(readFileSync(CFG_FILE, 'utf8')) : {}; // tests import pure fns without an instance
CFG.projects ??= {}; CFG.humanLabel ??= 'needs-human'; CFG.freshLabel ??= 'fresh'; CFG.landLabel ??= 'land'; CFG.maxWave ??= 5; CFG.maxRuns ??= 3; CFG.tickSec ??= 5; CFG.waveRetrySec ??= [60, 300, 900];
CFG.agent ??= {}; CFG.agent.user ??= 'agent';
const DIR = resolve(ROOT, CFG.stateDir ?? 'state'), CLOSED = ['done', 'cancelled'];
if (CFG.lific) CFG.lific.bin = resolve(ROOT, CFG.lific.bin);

const seen = new Map(); // log de-dup only: repeat decisions are logged once
const log = (key, ...a) => {
  const msg = a.join(' ');
  if (key && seen.get(key) === msg) return; else if (key) seen.set(key, msg);
  const line = `${new Date().toISOString().slice(11, 19)} ${msg}`;
  console.log(line); appendFileSync(`${DIR}/bridge.log`, line + '\n');
};
const run = (bin, args) => execFileSync(bin, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
// The tracker: Lific's CLI over HTTP, as the identity of $LIFIC_API_KEY. `--flag=value` so a value may start with a dash.
const t = (...a) => run(CFG.lific.bin, ['--json', '--backend', 'http', '--url', CFG.lific.url, ...a]);
const tj = (...a) => JSON.parse(t(...a) || 'null');
const LIFIC = () => [CFG.lific.bin, ['--json', '--backend', 'http', '--url', CFG.lific.url]];
const comment = (key, text) => t('comment', 'add', key, `--content=${text}`);
// A label edit is read-modify-write inside the CLI and loses to any concurrent write on the issue (a comment is enough): once more.
const relabel = (key, flag, label, ...extra) => { const go = () => t('issue', 'update', key, `--${flag}-label=${label}`, ...extra); return try_(go) ?? go(); };
const gh = (...a) => run('gh', a);
const H = (...a) => JSON.parse(run('herdr', a) || '{}').result; // cfg.herdr; some commands (pane run) print nothing
const try_ = (f) => { try { return f(); } catch { return null; } };

function observeTime(key, r, phase) {
  const end = Date.now();
  if (r?.timing) {
    const file = r.timing.phase === 'worker' && r.checkFile && `${r.checkFile}.timing`;
    const steps = file && try_(() => jsonLines(readCheckRecords(file)));
    const record = timingRecord(key, r.timing, end, steps);
    if (record) {
      try { appendFileSync(`${DIR}/issue-timing.jsonl`, JSON.stringify(record) + '\n', { mode: 0o600 }); }
      catch { console.warn('Could not write issue-timing.jsonl'); }
    }
  }
  if (phase) r.timing = { phase, start: end };
}

const USAGE = `${DIR}/codex-usage.jsonl`;
const USAGE_SCRIPT = fileURLToPath(new URL('./usage.mjs', import.meta.url));
let usageWriteFailed = false, quotaCheckAt = -Infinity;
function noteUsage(kind, fields) {
  try { appendUsage(USAGE, kind, fields); usageWriteFailed = false; }
  catch { if (!usageWriteFailed) console.warn('Could not write codex-usage.jsonl'); usageWriteFailed = true; }
}
function sampleQuota(profiles) {
  const workers = [...profiles.agents, profiles.advisor].some((a) => a?.provider === 'codex');
  if ((!workers && profiles.o?.provider !== 'codex') || Date.now() - quotaCheckAt < 15 * 60_000) return;
  quotaCheckAt = Date.now();
  const child = spawn(process.execPath, [USAGE_SCRIPT, '--sample', USAGE], {
    cwd: tmpdir(), env: workers ? agentEnv(process.env) : process.env, stdio: ['ignore', 'ignore', 'inherit'],
  });
  child.on('error', () => console.warn('Could not start Codex quota sampler'));
}
const usageCall = (role, model, effort) => ({ id: randomUUID(), role, model, effort, startedAt: new Date().toISOString() });

// ---- pure logic (tested in baton.test.mjs) ----
// list() takes a property value or raw model output: comma/newline separated, quotes/backticks/bullets/trailing
// punctuation stripped, prose (anything with a space) dropped.
export const list = (s) => (s ?? '').split(/[,\n]/).map((x) => x.replace(/[`'"*]/g, '').trim().replace(/^- /, '').replace(/[.;:]+$/, ''))
  .filter((x) => x && !/\s/.test(x));
export function estimatedPaths(out) {
  const paths = list(out);
  if (!paths.length) throw new Error('empty estimate');
  return paths;
}
// A project's `sharedPaths` (each issue writes its own piece there, a rebase merges them) do not count on either side, so
// a footprint of only them overlaps nothing. An empty footprint says nothing about what the issue touches: it overlaps everything.
export const overlaps = (a, b, shared = []) => {
  if (!a?.length || !b?.length) return true;
  const dir = (s) => s.replace(/\/+$/, ''), own = (fp) => fp.filter((x) => !shared.some((s) => dir(x) === dir(s) || x.startsWith(`${dir(s)}/`)));
  [a, b] = [own(a), own(b)];
  return a.some((x) => b.some((y) => x.startsWith(y) || y.startsWith(x)));
};
// A tracker issue in the scheduler's terms: text property `footprint` (null = not set yet: baton estimates it), text
// property `agent` (who holds it; an agent hands the issue on by naming another), native blockers, and Lific's `active`
// under the name the rest of this file uses. notified = the human was already pinged.
export const meta = (i, notified = []) => ({ ...i, labels: i.labels ?? [], blockedBy: i.blocked_by ?? [],
  footprint: i.properties?.footprint == null ? null : list(i.properties.footprint), agent: i.properties?.agent?.trim() || null,
  status: i.status === 'active' ? 'in_progress' : i.status, notified: notified.includes(i.identifier) });
// Human-label edge -> 'notify' (label appeared, not yet announced) | 'clear' (label gone, re-arm) | null.
export const notifyStep = (i) => (i.labels.includes(CFG.humanLabel) === i.notified ? null : i.notified ? 'clear' : 'notify');
// cfg.freshLabel on an issue = "its next run starts with a new session and a new worktree" (a plain rerun resumes
// both). 'rerun' now | 'wait' for the active run to end | 'on-assign' when the scheduler next starts it.
export const freshStep = (i, isAssigned, activeRuns) =>
  (!i.labels.includes(CFG.freshLabel) ? null : !isAssigned ? 'on-assign' : activeRuns ? 'wait' : 'rerun');
// New complete lines of an agent log from byte `pos` -> { pos: where the next read starts, out: what to show of them }.
// A line still being written (no newline yet) stays for the next read.
export function tail(buf, pos) {
  const end = buf.lastIndexOf('\n') + 1;
  return end <= pos ? { pos, out: [] } : { pos: end, out: buf.subarray(pos, end).toString('utf8').split('\n').flatMap(say).map(plain) };
}
// An in_progress issue: null = running or waiting to retry | 'park' it (waits on a blocker or a human) | 'start' the
// next run | 'stuck' = max runs of one agent in a row ended with nothing to show, so a human has to look.
export function runStep(alive, why, n, max = CFG.maxRuns, retry) {
  if (alive) return null;
  if (why) return 'park';
  if (retry) return retry.now >= retry.at && retry.room > 0 ? 'start' : null;
  return n >= max ? 'stuck' : 'start';
}
// Consume only this run's wrapper records. A later completion supersedes the same
// check even if its timeout changed. Other checks may have been running in parallel.
export function finishedRun(key, r, records, now, limited = false) {
  const { from, usage, checkFile, retry, ...next } = r;
  const pending = new Map();
  for (const e of jsonLines(records)) {
    if (e?.run !== runMark(key, r.total) || !Array.isArray(e.args) || !e.args.every((x) => typeof x === 'string')) continue;
    const id = JSON.stringify(e.args);
    if (!e.log) pending.delete(id);
    else if (typeof e.log === 'string' && Number.isFinite(e.seconds) && e.seconds > 0) pending.set(id, e);
  }
  if (pending.size) next.retry = { at: now + 5 * 60_000, checks: [...pending.values()] };
  if (limited || next.retry) next.n = Math.max(0, r.n - 1);
  return next;
}
// Codex prints local time, with an English month and ordinal day only for a reset on a different date.
function codexReset(message, now) {
  const m = /try again at (?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(1[0-2]|[1-9]):([0-5]\d) (AM|PM)\.?$/i.exec(message.trim());
  if (!m) return null;
  const date = new Date(now);
  if (m[1]) date.setFullYear(Number(m[3]), 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(m[1].toLowerCase()), Number(m[2]));
  date.setHours(Number(m[4]) % 12 + (m[6].toUpperCase() === 'PM' ? 12 : 0), Number(m[5]), 0, 0);
  return date.getTime() > now ? date.getTime() : null;
}
// agy error messages may carry an ISO timestamp or a relative reset duration ("resets in 2h 11m").
function agyReset(message, now) {
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(message);
  if (iso) {
    const at = Date.parse(iso[1]);
    if (Number.isFinite(at) && at > now) return at;
  }
  const rel = /(?:resets?|try again|retry)\s+in\s+(?:(\d+)\s*d(?:ays?)?\s*,?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*,?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*,?\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?/i.exec(message);
  if (rel) {
    const ms = (((Number(rel[1] || 0) * 24 + Number(rel[2] || 0)) * 60 + Number(rel[3] || 0)) * 60 + Number(rel[4] || 0)) * 1000;
    if (ms > 0) return now + ms;
  }
  return null;
}
// The part of an agent log one run wrote -> when the account's usage limit it ran into resets (ms), or null if it did
// not run into one. Claude Code ends such a run with a result `usage_limit_reached`, after a rejected rate_limit_event
// that carries the reset (s); without that event, 15 minutes.
export function limitedUntil(text, now, sameTimezone = true) {
  const es = text.split('\n').map((l) => try_(() => JSON.parse(l))).filter(Boolean);
  const quota = es.find((e) => e.type === 'turn.failed' && /you['’]ve hit your usage limit|usage_limit_reached|your workspace is out of credits|you hit your spend cap set (?:in|by the owner of) your workspace/i.test(e.error?.message));
  if (quota) return (sameTimezone ? codexReset(quota.error.message, now) : null) ?? now + 15 * 60_000;
  const agyQuota = es.find((e) => e.event === 'result' && e.result?.status === 'ERROR' && /\bresource_exhausted\b|quota\s+(?:exceeded|exhausted|reached|limit)|usage\s+limit|rate\s+limit\s+(?:exceeded|reached)|out\s+of\s+(?:quota|credits)|insufficient\s+quota/i.test(e.result?.error ?? ''));
  if (agyQuota) return agyReset(agyQuota.result.error, now) ?? now + 15 * 60_000;
  if (!es.some((e) => e.type === 'result' && e.api_error === 'usage_limit_reached')) return null;
  const at = es.filter((e) => e.type === 'rate_limit_event' && e.rate_limit_info?.status === 'rejected').map((e) => e.rate_limit_info.resetsAt * 1000);
  return at.length ? Math.max(...at) : now + 15 * 60_000;
}
// What an agent process gets: baton's environment, with every AGENT_X variable renamed to X (its own tracker key and
// GitHub token live in .env under that prefix, so baton itself never runs with them), plus `extra`.
export const agentEnv = (env, extra = {}) => ({ ...Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('AGENT_'))),
  ...Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('AGENT_')).map(([k, v]) => [k.slice(6), v])), ...extra });
// The agent's PATH: baton's `lific` wrapper, then the worktree's own npm tools (what `npm run` would add), then baton's.
export const agentPath = (bin, wt, path) => `${bin}:${wt}/node_modules/.bin:${path}`;
// Who runs the issue next: the agent its `agent` property names, else the one that ran it last, else the base worker
// (an issue a human set `active` by hand).
const isWorker = (name) => ['worker', 'worker-focused', 'worker-heavy'].includes(name);
export const holder = (i, r, dflt = 'worker') => i.agent ?? (r?.agent === 'advisor' ? (r.workerSession?.agent ?? 'worker') : r?.agent ?? dflt);
export const advisorRequest = (i) => {
  const id = Number(i.properties?.['advisor-request']);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};
export const consulting = (i, r) => isWorker(holder(i, r)) && (advisorRequest(i) !== null || r?.agent === 'advisor');
const PROVIDERS = ['claude', 'codex', 'agy'];
const checkProvider = (p) => {
  if (!PROVIDERS.includes(p)) throw new Error(`unknown agent provider "${p}"`);
  return p;
};
// config.json `provider`: a string for every role, or a map keyed by role (`orchestrator`, `advisor`, `worker`),
// specific agent/variant name, and optional `default`.
export function providerFor(cfg, name, orchestrator = 'orchestrator') {
  if (cfg == null) return 'claude';
  if (typeof cfg === 'string') return checkProvider(cfg);
  if (typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`unknown agent provider "${cfg}"`);
  for (const v of Object.values(cfg)) if (v != null) checkProvider(v);
  if (name && Object.hasOwn(cfg, name) && cfg[name] != null) return cfg[name];
  if (name === orchestrator && cfg.orchestrator != null) return cfg.orchestrator;
  if (name && name !== 'advisor' && name !== orchestrator && cfg.worker != null) return cfg.worker;
  return cfg.default ?? 'claude';
}
// Bundled profiles carry provider-specific model defaults. A local profile may name its model directly.
export function profile(a, fallback = 'claude', orchestrator = 'orchestrator') {
  const provider = checkProvider(a.provider ?? providerFor(fallback, a.name, orchestrator));
  return { ...a, provider, model: typeof a.model === 'string' ? a.model : a.model?.[provider] };
}
export function agentProfiles(all, fallback, orchestrator = 'orchestrator') {
  providerFor(fallback);
  const raw = new Map(all.map((a) => [a.name, a])), profiles = new Map();
  for (const [name, a] of raw) profiles.set(name, profile(a, fallback, orchestrator));
  for (const [name, a] of raw) for (const variant of a.variants ?? []) {
    if (profiles.has(variant.name)) continue;
    const explicit = typeof fallback === 'object' && fallback && Object.hasOwn(fallback, variant.name) ? fallback[variant.name] : null;
    const resolved = profile({ ...a, ...variant, provider: variant.provider ?? explicit ?? profiles.get(name).provider }, fallback, orchestrator);
    if (resolved.model) profiles.set(resolved.name, resolved);
  }
  return [...profiles.values()];
}
// Existing runs from before provider selection belong to Claude Code.
export const sameAgent = (r, a) => !!a && r?.agent === a.name && (r.provider ?? 'claude') === a.provider;
const sameAssignment = (r, a, i) => sameAgent(r, a) && (a.name !== 'advisor' || r.advisorRequest === advisorRequest(i));
export function runSession(r, a) {
  if (a.name === 'advisor') {
    const workerSession = isWorker(r.agent) ? { agent: r.agent, provider: r.provider ?? 'claude', session: r.session } : r.workerSession;
    return { session: null, workerSession };
  }
  if (r.agent === 'advisor' && r.workerSession && a.name === (r.workerSession.agent ?? 'worker') && r.workerSession.provider === a.provider)
    return { session: r.workerSession.session };
  return { session: sameAgent(r, a) ? r.session : null };
}
const codexStandard = ['-c', 'service_tier="default"'];
const agentEffort = (a) => a?.[`${a.provider}Effort`];
const effortFlag = (effort) => effort ? ['--effort', effort] : [];
function compactTokens(a) {
  const tokens = typeof a.compactTokens === 'number' ? a.compactTokens : a.compactTokens?.[a.provider];
  return tokens ?? (a.provider === 'codex' ? a.codexCompactTokens : undefined);
}
function codexWorkerSettings(a) {
  const compact = compactTokens(a);
  const worker = isWorker(a.name);
  return [...(worker || a.name === 'advisor' ? codexStandard : []),
    ...(worker && a.model ? ['-c', `agents.default_subagent_model=${JSON.stringify(a.model)}`] : []),
    ...(worker && a.codexEffort ? ['-c', `agents.default_subagent_reasoning_effort=${JSON.stringify(a.codexEffort)}`] : []),
    ...(a.codexToolOutputTokens ? ['-c', `tool_output_token_limit=${a.codexToolOutputTokens}`] : []),
    ...(compact ? ['-c', `model_auto_compact_token_limit=${compact}`] : [])];
}
const shellArg = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const inboxEvents = ['PostToolUse', 'Stop'];
export function inboxSettings(path) {
  const command = shellArg(path);
  return {
    claude: JSON.stringify({ hooks: Object.fromEntries(inboxEvents.map((e) => [e, [{ hooks: [{ type: 'command', command }] }]])) }),
    codex: inboxEvents.flatMap((e) => ['-c', `hooks.${e}=[{hooks=[{type="command",command=${JSON.stringify(command + ' codex')}}]}]`]),
    agy: JSON.stringify({
      'baton-inbox': {
        PreInvocation: [{ type: 'command', command: `${command} agy` }],
        Stop: [{ type: 'command', command: `${command} agy` }],
      },
    }, null, 2),
  };
}
export function runCommand(a, session, first, hooks, prompt, cfg = {}, contextDir) {
  const model = a.model ? ['--model', a.model] : [];
  const context = contextDir ? ['--add-dir', contextDir] : [];
  if (a.provider === 'codex') {
    const cmd = cfg.codexCmd ?? ['codex', 'exec', '--approve-for-me'];
    const trust = cmd.includes('--trust') || cmd.includes('--ignore-user-config') ? [] : ['--trust'];
    return [...cmd, ...trust, '--json', ...hooks.codex, ...model, ...effortFlag(a.codexEffort), ...codexWorkerSettings(a), ...context,
      ...(first ? [] : ['resume', session]), '--', prompt];
  }
  if (a.provider === 'agy') {
    const cmd = cfg.agyCmd ?? ['agy', '--dangerously-skip-permissions'];
    return [...cmd, '--output-format', 'stream-json', '--disable-slash-commands', ...model, ...effortFlag(a.agyEffort), ...context,
      ...(first ? [] : ['--conversation', session]), `--print=${prompt}`];
  }
  const compact = compactTokens(a);
  return [...(cfg.cmd ?? ['claude', '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto']),
    ...model, ...effortFlag(a.claudeEffort), ...(compact ? ['--autocompact', String(compact)] : []), ...context,
    first ? '--session-id' : '--resume', session, '--settings', hooks.claude, prompt];
}
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Codex assigns the thread id. Only the current run's own startup event may select the next session.
export function codexThread(log, previous = null) {
  for (const line of log.split('\n')) {
    if (line.startsWith('Error: thread/resume:') && line.includes(`no rollout found for thread id ${previous} `)) return null;
    const e = try_(() => JSON.parse(line));
    if (e?.type === 'thread.started' && typeof e.thread_id === 'string' && UUID.test(e.thread_id)) return e.thread_id;
  }
  // A transient startup error leaves the saved thread usable. A deleted rollout needs a fresh start.
  return previous;
}
// agy assigns the conversation id in its init event; an error result echoes the missing id, so ignore it there.
export function agySession(log, previous = null) {
  for (const line of log.split('\n')) {
    if (previous && line.includes(`conversation "${previous}" not found`)) return null;
    const e = try_(() => JSON.parse(line));
    if (previous && e?.event === 'result' && e.result?.status === 'ERROR' && e.result?.error?.includes(`conversation "${previous}" not found`)) return null;
    if (e?.event === 'init' && typeof e.conversation_id === 'string' && UUID.test(e.conversation_id)) return e.conversation_id;
  }
  return previous;
}
// The config's projects that baton's own tracker identity does not see (listed = `project list` names). Lific hides such
// a project, and drops its issues from every `blocked_by` too, so a blocker there does not hold anything.
export const unseen = (cfgProjects, listed) => Object.keys(cfgProjects).filter((n) => !listed.includes(n));
// The issues of `flight` (same project) whose footprint overlaps i's.
export const clashes = (i, flight, shared = []) => flight.filter((f) => f !== i && f.project_id === i.project_id && overlaps(f.footprint, i.footprint, shared)).map((f) => f.identifier);
// null = may start now; otherwise why not. flight = issues already held by agents or picked for this wave. statusOf(key) -> issue status.
// A project with `overlap` lets footprints overlap: the land queue merges the branches and a conflict goes back to an agent.
export function whyNot(i, flight, statusOf, shared = [], overlap = false) {
  const open = i.blockedBy.filter((k) => statusOf(k) !== 'done');
  if (open.length) return `blocked by ${open}`;
  if (i.labels.includes(CFG.humanLabel)) return CFG.humanLabel;
  if (i.properties?.['footprint-request'] != null) return 'footprint requested';
  // Lific's assignment: an issue nobody is assigned is the agents'; "any person" or named people keep it for humans.
  if (i.needs_human || i.assignees?.length) return `for ${i.assignees?.length ? i.assignees.map((a) => `@${a.username}`) : 'a person'}`;
  const clash = overlap ? [] : clashes(i, flight, shared);
  return clash.length ? `footprint overlaps ${clash[0]}` : null;
}
// The open issues as the last wave left them. A change of this (a slot came free, a new board order, an edited
// issue) ends every refusal.
export const snapshot = (issues) => JSON.stringify(issues.map((i) => [i.identifier, i.status, i.agent, i.labels, i.blockedBy,
  i.duplicates, i.duplicated_by, i.sort_order, i.footprint, i.title, i.description, advisorRequest(i), i.properties?.['footprint-request']]));
// Refused = offered to a wave and not started, kept as key -> people's comments then. A refused issue is not offered
// again, so the next wave is asked about the ones behind it (one refused issue overlapping the rest held the whole
// queue). The refusal lasts while the issues stand as they were (same) and nobody comments on it (saidOf(key)).
export const refuse = (refused, waiting, started) => ({ ...refused,
  ...Object.fromEntries(waiting.filter((i) => !started.includes(i.identifier)).map((i) => [i.identifier, JSON.stringify(i.said ?? [])])) });
export const stillRefused = (refused, same, saidOf) => same ? Object.fromEntries(Object.entries(refused).filter(([k, s]) => saidOf(k) === s)) : {};
// Everything startable refused and nothing changed: ask from the top again? Only while nothing runs (one wrong
// "nothing" must not hold the queue until a human touches an issue): once per pause, `sec` after the `empties`-th such
// round in a row. Past the last pause the answers stand until something changes.
export const again = (empties, sec, pauses = CFG.waveRetrySec) => empties > 0 && sec >= pauses[empties - 1];
// The orchestrator's fixes for the offered issues it leaves out (lines picks() does not take): `<KEY> after <OTHER>: why`
// links a blocker, `<KEY> duplicate <OTHER>: why` asks a person about two open issues, and `<KEY> human: why` asks a person directly.
export function fixes(out, keys, open) {
  const by = Object.fromEntries(open.filter((i) => !CLOSED.includes(i.status)).map((i) => [i.identifier, [...i.blockedBy]])), res = [];
  const waits = (k, on, seen = new Set()) => k === on || (!seen.has(k) && (seen.add(k), (by[k] ?? []).some((b) => waits(b, on, seen))));
  for (const l of out.split('\n')) {
    const m = /^\W*([A-Z][A-Z0-9]*-\d+)\s+(?:(after|duplicate)\s+([A-Z][A-Z0-9]*-\d+)|human)\b\W*(.*)$/i.exec(l.replace(/[`*]/g, ''));
    if (!m) continue;
    const [, key, action, other, reason] = m;
    if (!keys.includes(key) || res.some((r) => r.key === key)) continue;
    const why = reason.trim().slice(0, 300) || 'no reason given';
    if (!action) res.push({ key, why });
    else if (by[other] && other !== key) {
      if (action.toLowerCase() === 'duplicate') res.push({ key, duplicate: other, why });
      else if (!waits(other, key)) by[key]?.push(other), res.push({ key, after: other, why });
    }
  }
  return res;
}
// Keep the hard gates in board order. Prefer fresh work disjoint from all resumptions,
// held issues and earlier choices. Overlap is a fallback only for projects that allow it.
export function offer(todo, ok, parked, max = CFG.maxWave, prefer = () => true) {
  const resumes = [], fresh = [], fallback = [], taken = [];
  const returning = todo.filter(parked);
  for (const i of todo) {
    if (parked(i)) {
      if (ok(i, [])) {
        resumes.push(i);
        taken.push(i);
      }
      continue;
    }
    if (fresh.length >= max) continue;
    // Once we could fill the window, only look further at already known footprints.
    if (fresh.length + fallback.length >= max && i.footprint == null) continue;
    if (!ok(i, taken)) continue;
    if (prefer(i, [...returning.filter(x => x.footprint != null), ...fresh])) {
      fresh.push(i);
      taken.push(i);
    } else fallback.push(i);
  }
  return [...resumes, ...fresh, ...fallback.slice(0, max - fresh.length)];
}
// A delayed check keeps its active issue and footprint, but releases the worker slot.
export const slots = (issues, max = CFG.maxWave, runs = {}) =>
  max - issues.filter((i) => i.status === 'in_progress' && !runs[i.identifier]?.retry).length;
// One WAITING issue as the orchestrator sees it (r = its run, if it was started before). Its blockers come with their
// status: a description that still says "waits for X" must not outweigh the tracker. i.shares: the issues in work or
// waiting its footprint overlaps (a project with `overlap` only).
export const offered = (i, repo, r, statusOf) => `## ${i.identifier} [${repo}] ${i.title}\nstatus: ${r ? `started earlier by ${r.agent === 'advisor' ? holder(i, r) : r.agent}, parked` : 'todo (not started)'}; ` +
  `labels: ${i.labels.join(', ') || '-'}; footprint: ${i.footprint.join(', ') || '-'}${i.shares?.length ? ` (overlaps ${i.shares.join(', ')})` : ''}; blockers: ${i.blockedBy.map((k) => `${k} (${statusOf(k)})`).join(', ') || 'none'}\n${i.description ?? ''}` +
  (i.duplicated_by?.length ? `\nDuplicate reports for this issue: ${i.duplicated_by.map((k) => `${k} (${statusOf(k)})`).join(', ')}` : '') +
  (i.said?.length ? `\nComments from people since (latest last; they may settle what the description leaves open):\n${i.said.map((c) => `- ${c}`).join('\n')}` : '');
// What people wrote on a waiting issue, for the orchestrator (a decision is often given in a comment, not in the
// description): the last `n` comments not by the agents' tracker user, oldest first, one capped line each.
export const said = (comments, bot = CFG.agent.user, n = 5) => comments.filter((c) => c.author !== bot)
  .sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(-n).map((c) => `${c.author}: ${c.content.replace(/\s+/g, ' ').trim().slice(0, 600)}`);
// The agents (agents/*.json, then cfg.agents: a later file with the same name wins) -> the orchestrator, named
// cfg.orchestrator (default "orchestrator"), the on-demand advisor, and the agents the wave can assign.
export function team(all, who = 'orchestrator') {
  const advisor = all.find((a) => a.name === 'advisor');
  const o = all.find((a) => a.name === who && a !== advisor);
  return { o, advisor, agents: all.filter((a) => a !== o && a !== advisor) };
}
export function issueAgent(i, r, { agents, advisor }) {
  const name = holder(i, r);
  return isWorker(name) && advisorRequest(i) ? { name: 'advisor', agent: advisor }
    : { name, agent: agents.find((a) => a.name === name) };
}
export const keepRetry = (i, r, profiles, statusOf) => i?.status === 'in_progress' &&
  sameAssignment(r, issueAgent(i, r, profiles).agent, i) && !whyNot(i, [], statusOf);
// Orchestrator reply, one `KEY agent-name` per line -> [{ key, agent }]; unknown keys/agents, repeats and prose are dropped.
export function picks(out, keys, agents) {
  const res = [];
  for (const l of out.split('\n')) {
    const mm = /([A-Z][A-Z0-9]*-\d+)\W+(.+)/.exec(l), name = mm?.[2].replace(/[`*"'.]/g, '').trim().toLowerCase();
    const agent = agents.find((a) => a.toLowerCase() === name);
    if (agent && keys.includes(mm[1]) && !res.some((r) => r.key === mm[1])) res.push({ key: mm[1], agent });
  }
  return res;
}
// Why a wave came out empty, for the log: the orchestrator's reply on one line, capped.
export const reason = (out) => out.replace(/\s+/g, ' ').trim().slice(0, 300) || 'empty reply';
// A run's own comments: the agents share one tracker user, so the author does not tell them apart. baton's `lific` wrapper
// appends the run's mark ($BATON_RUN) to every comment it adds, an HTML comment rendered markdown does not show.
export const runMark = (key, n) => `<!-- baton ${key} run ${n} -->`;
const adviceMark = (id) => `<!-- baton advisor: ${id} -->`;
export function consultation(i, r, comments, bot = CFG.agent.user) {
  const id = advisorRequest(i), own = comments.filter((c) => c.author === bot);
  const request = own.find((c) => c.id === id);
  const answer = r?.agent === 'advisor' && r.advisorRequest === id && own.find((c) => {
    const lines = c.content.split('\n');
    return lines.includes(adviceMark(id)) && lines.includes(runMark(i.identifier, r.total));
  });
  return { request, answer: answer || undefined };
}
// `lific` arguments with `mark` appended to the content of a `comment add` (--content X, --content=X, -c X, -cX); any other command as it is.
export function marked(args, mark) {
  const at = args.findIndex((a, k) => a === 'comment' && args[k + 1] === 'add'), add = (a) => `${a}\n\n${mark}`;
  if (!mark || at < 0) return args;
  return args.map((a, k) => (k < at + 2 ? a : ['--content', '-c'].includes(args[k - 1]) || /^(--content=|-c.)/.test(a) ? add(a) : a));
}
function matchingReport(issues, signature) {
  const matches = new Map(issues.filter((i) => i.properties?.['defect-signature'] === signature).map((i) => [i.identifier, i]));
  if (matches.size > 1) throw new Error(`More than one open issue has defect signature ${signature}: ${[...matches.keys()].join(', ')}`);
  return matches.values().next().value;
}
// Runs under the worker wrapper's flock. Keep lookup and creation together even if two workers took the same report path.
function reportIssue(bin, args) {
  const { parseArgs } = require('node:util'), { execFileSync } = require('node:child_process');
  const { values } = parseArgs({ args, options: { project: { type: 'string', short: 'p' }, signature: { type: 'string' },
    title: { type: 'string', short: 't' }, description: { type: 'string', short: 'd' }, footprint: { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('Usage: lific issue report --project <PREFIX> --signature <DEFECT> --title <TITLE> --description <DETAILS> [--footprint <PATHS>] [--json]');
    return;
  }
  const { project, signature, title, description, footprint } = values;
  if (!project?.trim() || !title?.trim() || !description?.trim() || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(signature ?? '')) {
    throw new Error('A defect report needs --project, --title, --description, and a lowercase --signature such as snap-configure-closes-without-dialog');
  }
  const tracker = (...a) => JSON.parse(execFileSync(bin, ['--backend', 'http', '--json', ...a],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }));
  const limit = 500;
  const issues = ['backlog', 'todo', 'active', 'in_review'].flatMap((status) => {
    const listed = tracker('issue', 'list', `--project=${project}`, `--status=${status}`, `--limit=${limit}`);
    if (listed.length >= limit) throw new Error(`Cannot check all ${status} issues in ${project} for a duplicate`);
    return listed;
  });
  const found = matchingReport(issues, signature), source = process.env.BATON_ISSUE;
  const details = source ? `Обнаружено при работе над задачей ${source}.\n\n${description}` : description;
  if (found) tracker(...marked(['comment', 'add', found.identifier, `--content=${title}\n\n${details}`], process.env.BATON_RUN));
  const issue = found ?? tracker('issue', 'create', `--project=${project}`, '--status=todo', `--title=${title}`, `--description=${details}`,
    `--set=defect-signature=${signature}`, ...(footprint ? [`--set=footprint=${footprint}`] : []));
  console.log(values.json ? JSON.stringify({ ...issue, reused: Boolean(found) }) : `${found ? 'Reused' : 'Created'} ${issue.identifier}`);
}
// The agents' `lific` (saved as .cjs under baton's "type": "module") pins the HTTP backend and marks the run's comments.
export const lificWrapper = (node, bin) => `#!${node}
${marked}
const bin = ${JSON.stringify(bin)}, args = process.argv.slice(2), offset = args[0] === '--json' ? 1 : 0;
const report = args[offset] === 'issue' && args[offset + 1] === 'report';
const reportCode = ${JSON.stringify(`${matchingReport}\n${marked}\n${reportIssue}
try { reportIssue(process.argv[1], process.argv.slice(2)); }
catch (error) { console.error(error.stderr?.trim() || error.message); process.exitCode = 1; }`)};
const [command, argv] = report
  ? ['flock', ['--no-fork', '--timeout', '30', '--conflict-exit-code', '75', __dirname + '/issue-report.lock', process.execPath, '--input-type=commonjs', '-e', reportCode,
    '--', bin, ...args.slice(offset + 2), ...args.slice(0, offset)]]
  : [bin, ['--backend', 'http', ...marked(args, process.env.BATON_RUN)]];
const r = require('child_process').spawnSync(command, argv, { stdio: 'inherit' });
if (r.error) console.error(r.error.message);
if (report && r.status === 75) console.error('Timed out waiting for another worker to finish filing an issue');
process.exitCode = r.status ?? 1;
`;
// What a running agent hears (r.heard = the newest comment id it has seen or was told of): the comments on its issue newer
// than `since`, oldest first -> { since, said }. Its own comments (the agents' user, its run's mark) only move `since`;
// one by the agent of another issue is heard like a person's.
export function news(comments, since, mark, bot = CFG.agent.user) {
  const fresh = comments.filter((c) => c.id > since).sort((a, b) => a.id - b.id);
  return { since: Math.max(since, ...fresh.map((c) => c.id)), said: fresh.filter((c) => !(c.author === bot && c.content.includes(mark))).map((c) => `${c.author}: ${c.content}`) };
}
// Claim the inbox once, even if two tools complete together. Subagents leave it to the issue's main agent.
export const inboxHook = (node) => `#!${node}
const fs = require('fs'), f = process.env.BATON_INBOX, read = f + '.read.' + process.pid, agy = process.argv[2] === 'agy';
let s = ''; process.stdin.on('data', (d) => (s += d)).on('end', () => {
  let event;
  try { event = JSON.parse(s); } catch { if (agy) console.log('{}'); return; }
  if (agy) {
    const ev = event.hookEventName, sub = event.rootConversationId && event.conversationId && event.conversationId !== event.rootConversationId;
    if (!f || sub || !['PreInvocation', 'Stop'].includes(ev)) { console.log('{}'); return; }
    try { fs.renameSync(f, read); } catch (e) { if (e.code === 'ENOENT') { console.log('{}'); return; } throw e; }
    const message = fs.readFileSync(read, 'utf8'); fs.rmSync(read);
    console.log(JSON.stringify(ev === 'Stop' ? { decision: 'continue', reason: message }
      : { injectSteps: [{ systemMessage: { systemMessage: message } }] }));
    return;
  }
  if (!f || event.agent_id || !['PostToolUse', 'Stop'].includes(event.hook_event_name)) return;
  try { fs.renameSync(f, read); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const message = fs.readFileSync(read, 'utf8'); fs.rmSync(read);
  if (process.argv[2] === 'codex') {
    console.log(JSON.stringify(event.hook_event_name === 'Stop' ? { decision: 'block', reason: message }
      : { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: message } }));
  } else { process.stderr.write(message); process.exitCode = 2; }
});
`;
// Manual board order (what the human dragged higher goes first); issue number breaks ties.
export const byBoard = (a, b) => a.sort_order - b.sort_order || a.sequence - b.sequence;

// The path list for the footprint prompt: every file while the repo is small, otherwise its directories cut to the
// deepest level that still fits the budget (so every top-level area stays visible rather than an alphabetical prefix).
export function repoMap(paths, budget = 40000) {
  const all = paths.join('\n');
  if (all.length <= budget) return all;
  for (let depth = 8; depth > 1; depth--) {
    const dirs = [...new Set(paths.map((f) => f.split('/').slice(0, -1).slice(0, depth).join('/') + '/'))].join('\n');
    if (dirs.length <= budget) return dirs;
  }
  return [...new Set(paths.map((f) => f.split('/')[0]))].join('\n');
}
export const footprintPrompt = (p, i, files) =>
  `Repo paths:\n${files}\n\nTask:\n${i.title}\n${i.description ?? ''}\n\n${p.footprintHint ?? ''}\n` +
  (p.sharedPaths?.length ? `If the task only edits shared paths (${p.sharedPaths.join(', ')}), list those paths even if the hint above excludes them.\n` : '') +
  'Reply with ONLY a comma-separated list of repo paths this task will create or edit.';

// A tick can build the offer more than once. Retry failures only when the next tick reads the board.
export function waveFootprints(estimate, save, failed) {
  const skipped = new Set();
  return i => {
    if (i.footprint != null) return true;
    if (skipped.has(i)) return false;
    try {
      const fp = estimatedPaths(estimate(i));
      save(i, fp.join(', '));
      i.footprint = fp;
      return true;
    } catch (e) {
      skipped.add(i);
      failed(i, String(e?.message ?? e).split('\n')[0]);
      return false;
    }
  };
}

export function requestedFootprint(issue, comments, bot = CFG.agent.user) {
  const requestId = Number(issue.properties?.['footprint-request']);
  if (!Number.isSafeInteger(requestId) || requestId <= 0) return null;
  const request = comments.find((c) => c.id === requestId && c.author === bot);
  const marker = request?.content?.match(/^<!-- baton footprint( request)?: (.+?) -->$/m);
  if (!marker) return null;
  const [, automatic, value] = marker;
  const paths = value.split(',').map((path) => path.trim().replace(/^`([^`]+)`$/, '$1'));
  // The overlap gate compares repo-relative paths as strings, so aliases would bypass it.
  if (paths.some((path) => /[\s\\`'"*?\x00-\x1f]/.test(path) || /^([a-z]:|\/)/i.test(path) ||
    path.replace(/\/$/, '').split('/').some((part) => !part || part === '.' || part === '..'))) return null;
  return { footprint: [...new Set([...(issue.footprint ?? []), ...paths])], clearHumanHold: !automatic };
}

export const footprintPolicy = p => [
  'Current project footprint policy (also applies on resume):',
  ...(p.sharedPaths?.length ? [`For this issue's work, paths equal to or under these shared paths need no footprint entry or approval: ${p.sharedPaths.join(', ')}.`] : []),
  p.overlap === true ? 'Add any other missing paths required by the agreed task to its current footprint before editing. Keep the other required entries; do not park for a path alone.'
    : 'For missing non-shared paths required by the agreed task, request them before editing. ' +
      'Use lific comment add <KEY> --json --content=... to explain why and include a line `<!-- baton footprint request: path/a, path/b/ -->` with the actual comma-separated paths. ' +
      'Use the comment id in `lific issue update <KEY> --set footprint-request=<COMMENT-ID>`, then stop before editing those paths. ' +
      'Baton expands the footprint automatically and resumes the issue when the paths are available. The request is enough to end the run. ' +
      'Use this protocol on resume in place of any earlier footprint approval instructions.',
  'This policy does not authorize expanding the task itself.',
].join(' ');
const languagePolicy = 'Write project and agent instructions in English. Write every new Lific issue title and description in Russian, ' +
  'including follow-ups and defect reports. Preserve code, commands, paths, identifiers and quoted output as written.';
const reportPolicy = 'Use these rules for incidental findings on every run, including resumes. Preserve explicit maintainer directions and required reviews. ' +
  'Keep regressions introduced or worsened by this branch in this issue. Include small related fixes and tests here, even for pre-existing defects, ' +
  'when they serve the same goal without materially increasing scope or risk. Follow the footprint policy before editing. ' +
  'After a clean review, keep independent pre-existing defects separate. Reopen for regressions, missed requirements or unsafe delivery. ' +
  'If the same root cause survives two fixes, consult the advisor about the design where available. Follow project review rules. ' +
  'Record optional ideas, minor unrelated observations and unconfirmed suspicions in the issue comment only. Investigate risks to safe delivery before hand-off. ' +
  'Open or reuse a follow-up only for a confirmed, significant independent problem, a fix requiring substantially broader work or a cross-project dependency. ' +
  'Group symptoms with the same root cause. Name the source issue and explain why separate work is necessary. Link blockers required for safe delivery. ' +
  'Before filing a defect, use `lific search --project <PREFIX> <failing check or symptom>` and inspect likely open matches. ' +
  'Add new reproduction or test evidence to a confirmed match. Otherwise use `lific issue report --project <PREFIX> --signature <failure-slug> ' +
  '--title <TITLE> --description <DETAILS> --footprint <PATHS>`. Choose the slug from the operation and exact observed failure, independent of the source issue and commit. ' +
  'Use the issue key returned by the command for follow-up and blocker links.';

// The first prompt of an agent on an issue: its own instructions (project-independent), the issue, and what only this
// project's repo needs (p.instructions).
export const firstPrompt = (a, p, i) => `${a.instructions}\n\nYour issue: ${i.identifier}. Repo ${p.repo}, base branch \`${p.base}\`.` +
  (p.instructions ? `\n\nProject guidance:\n${p.instructions}` : '');
const consultPolicy = 'If a consequential technical decision within the current issue warrants a second opinion, ask the advisor one focused question. ' +
  'Use `lific comment add <KEY> --json --content=...` to record the question, constraints, options you considered, evidence you gathered, ' +
  'and the relevant files or symbols. Set `lific issue update <KEY> --set advisor-request=<COMMENT-ID>` with the new comment ID and end your turn. ' +
  'Baton returns you to this session after the consultation. Keep ownership of implementation and verification. Do not repeat a question already answered.';
const contextPolicy = 'Use `baton-check <command> [args...]` for noisy builds and tests, e.g. `baton-check timeout 1200 npm test`. ' +
  'For timing, prefix independent reviewer commands with `baton-check --review` where compatible. This passes through stdin, stdout and stderr. Preserve review rules and timeouts. ' +
  'For Haxe builds and other memory-intensive checks, use `baton-check --wait-memory <command> [args...]` so the command waits for enough memory before it starts. ' +
  'It saves stdout and stderr to a file, prints an excerpt, and returns the command exit status. On failure, search the saved log for the failing check or error with `rg -n -m 8 -M 320 --max-columns-preview`, then read a small line range around the match. Reuse that log for diagnosis. ' +
  'During implementation, choose the smallest check that can verify the current change. Before hand-off, follow the project\'s required checks. If the landing gate returns the issue, start from the named failing stage and its saved output. ' +
  'Use the project\'s code lookup rules. Start from the footprint and named symbols. Where permitted, find known names together, then read nearby needed ranges in one tool call. ' +
  'If the project uses a symbol tool such as Serena, use its outline or location lookups for discovery, read adjacent located ranges together where the project allows it, and use symbol lookups for exact bodies and references. ' +
  'When delegating an investigation, give each agent a distinct question and ask for conclusions with file and symbol references. Reuse those findings when you converge. ' +
  'For long work, replace the issue checkpoint with `baton-context save` (Markdown on stdin) after each completed investigation or implementation phase, and before a consultation or hand-off. ' +
  'Record the current objective, findings with paths and symbols, failed approaches worth remembering, changed files, last check with its log path, and next step. Keep the whole note under 6,000 bytes. ' +
  'After context compaction, use `baton-context show` before exploring again. Use the recorded conclusions, and check the exact lines when a file changed or the next edit needs them.';
const retryPolicy = 'When baton-check itself prints "baton-check: test slot retry recorded", account for any other checks in flight, save a checkpoint with the pending checks and logs, ' +
  'leave the issue active and the index intact, and end the run. This is a valid run ending. Do not retry immediately, bypass the queue or add needs-human for this wait. ' +
  'Baton will resume you after a delay. Keep manual stops, gate:spec and human QA in force. Handle other failures and timeouts normally.';
function retryPrompt(retry) {
  return 'Check the current issue and any human instructions first. Retry the unfinished checks in the existing worktree through the project queue ' +
    'with the bounded timeouts below, then continue the normal workflow. Each command follows its previous log path.\n' +
    retry.checks.map(({ memory, seconds, args, log }) => {
      const budget = Math.max(seconds, Math.min(3600, Math.ceil(seconds * 2)));
      return `${log}\nbaton-check ${memory ? '--wait-memory ' : ''}timeout ${budget} tools/check ${args.map(shellArg).join(' ')}`;
    }).join('\n');
}
export function runPrompt(a, p, i, first, request, consulted, agents = [], checkpoint = '', retry) {
  const comments = `lific comment list ${i.identifier} --limit 10`;
  const prompt = first ? firstPrompt(a, p, i) : `Continue issue ${i.identifier}: check its labels and read new comments with \`${comments}\`. Page back with \`--offset\` when needed to reach the last comment you saw.`;
  if (a.name === 'advisor') return `${prompt}\n\n${languagePolicy}\n\nConsultation request (Lific comment ${request.id}):\n\n${request.content}\n\n` +
    `Post your recommendation on this issue with a separate line \`${adviceMark(request.id)}\`, then end your turn.`;
  const delegation = isWorker(a.name) && a.provider === 'codex'
    ? 'For any Codex subagents, use the configured default model and reasoning effort.' : '';
  const canEscalate = isWorker(a.name) && a.name !== 'worker-heavy' && agents.some((candidate) => candidate.name === 'worker-heavy');
  const escalation = canEscalate ? 'If a focused attempt leaves hard diagnosis or implementation blocked and the project allows this hand-off, ' +
    'leave a brief on the issue with the worktree state, evidence, last check and log path, and next step. Then use ' +
    `\`lific issue update ${i.identifier} --set agent=worker-heavy\` and stop. For a single decision you can implement yourself, use the advisor.` : '';
  return [prompt, languagePolicy, footprintPolicy(p), reportPolicy, contextPolicy, retryPolicy,
    ...(checkpoint.trim() ? [`Worker checkpoint (working notes, verify against the current issue and files):\n${checkpoint.trimEnd()}`] : []),
    ...(retry ? [retryPrompt(retry)] : []),
    ...(isWorker(a.name) ? [consultPolicy] : []),
    ...[delegation, escalation].filter(Boolean),
    ...(consulted ? [`Read the advice marked \`${adviceMark(consulted)}\` or the Bridge comment about this request in Lific, then continue your work.`] : []),
  ].join('\n\n');
}
// p.setup: a shell command that prepares a new issue worktree (toolchain, LSP config, submodules) before the agent's
// session and its MCP servers start in it. null = done or nothing to do; otherwise the tail of what it printed.
// ponytail: it runs inside the tick with no timeout, so a slow setup delays every other issue; make it async if that hurts.
export function setup(p, key, wt, src) {
  if (!p.setup) return null;
  try {
    execFileSync('sh', ['-c', `exec 2>&1\n${p.setup}`], { cwd: wt, env: { ...process.env, BATON_SOURCE: src, BATON_ISSUE: key }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: Infinity });
    return null;
  } catch (e) { return (e.stdout?.trim() || e.message).slice(-1500); }
}

export const milestoneQueueEmpty = (issues, projects) => !issues.some((i) =>
  Object.hasOwn(projects, i.project_id) && (i.status === 'todo' || i.status === 'in_progress'));
// The idle gate includes the todo and active queues and the project's land queue. The base must have moved past the
// last green commit, this commit must be untried, every issue filed by the last red milestone must be closed, and the
// land queue must have merged work since the last try: a direct push alone does not start one.
export const milestoneDue = (idle, head, green, tried, open, landed = true) => idle && !!head && head !== green && head !== tried && !open && landed;
// The land queue's merge subject `Merge <branch> (<KEY>)` among the merge subjects since the last milestone; null = the
// range is unreadable (no commit to start from, history rewritten): count it as work.
export const landedWork = (subjects) => !subjects || subjects.some((s) => /^Merge \S+ \([A-Z][A-Z0-9]*-\d+\)$/.test(s));
// The labels of the red stages in a milestone's output: capture group 1 of `re` (p.milestone.failed), each once.
export const redStages = (out, re) => (re ? [...new Set([...out.matchAll(new RegExp(re, 'gm'))].map((m) => m[1].trim()))] : []);
// The bisect's verdict: git bisect's own line `<sha> is the first bad commit`; key = the issue the commit's subject names.
export function culprit(out, subjectOf) {
  const sha = /\b([0-9a-f]{7,40}) is the first bad commit\b/.exec(out)?.[1], subject = sha && (subjectOf(sha) ?? '').trim();
  return sha ? { sha, subject, key: /\b[A-Z][A-Z0-9]*-\d+\b/.exec(subject)?.[0] ?? null } : null;
}
// What the output says about one stage: from the first line naming it to the next one (its header and result), capped.
export function excerpt(out, stage, max = 3000) {
  const lines = out.split('\n'), a = lines.findIndex((l) => l.includes(stage)), b = lines.findIndex((l, n) => n > a && l.includes(stage));
  return (a < 0 ? lines.slice(-40) : lines.slice(a, b < 0 ? a + 40 : b + 1)).join('\n').slice(-max);
}
// The todo issue for one red stage (stage = null: the milestone failed without naming one: a timeout, a setup error).
export function fixIssue(p, sha, stage, c, text, logs) {
  const m = p.milestone, at = `Проверка \`${m.cmd}\` завершилась ошибкой на коммите ${sha.slice(0, 10)} (origin/${p.base}).`;
  if (!stage) return { title: `Сбой проверки milestone на ${sha.slice(0, 10)} без указания этапа`,
    description: `${at} Не удалось определить этап сбоя.\n\nПоследние строки вывода:\n\n\`\`\`\n${text}\n\`\`\`\n\nЖурнал: ${logs.join(', ')}` };
  return { title: `Сбой проверки milestone на этапе «${stage}»${c ? ` начиная с ${c.sha.slice(0, 10)}${c.key ? ` (${c.key})` : ''}` : ''}`,
    description: `${at}${m.tag ? ` Тег \`${m.tag}\` останется на прежнем коммите до успешной проверки milestone.` : ''}\n\n- Этап: ${stage}\n` +
      `- Первый коммит со сбоем: ${c ? `${c.sha} ${c.subject}` : 'не найден при поиске через git bisect'}\n- Задача этого коммита: ${c?.key ?? '-'}\n\n` +
      `Вывод этапа:\n\n\`\`\`\n${text}\n\`\`\`\n\nЖурналы: ${logs.join(', ')}` };
}

// p.land: the issues (of one project) ready to land, in board order: in review, labelled cfg.landLabel, not for a person,
// every blocker done (a blocker in the same queue lands first: what waits on it goes in the batch after), and the run
// that handed it over has ended (its Stop hooks, a review gate, may still commit after the hand-off); at most `max`.
const inLand = (i) => i.status === 'in_review' && i.labels.includes(CFG.landLabel);
const landWait = (i, statusOf, running) => i.labels.includes(CFG.humanLabel) ? CFG.humanLabel :
  i.blockedBy.filter((k) => statusOf(k) !== 'done').join(', ') || (running(i.identifier) ? 'worker' : '');
export const landable = (issues, max = Infinity, statusOf = () => 'done', running = () => false) =>
  issues.filter((i) => inLand(i) && !landWait(i, statusOf, running)).slice(0, max);
// Rank only the land queue. The wave and the board keep their own order.
export function landQueue(mine, issues, statusOf, running, batch = []) {
  const order = ['land-first', 'unblocks', ''];
  const blocked = new Set(issues.flatMap((i) => CLOSED.includes(i.status) ? [] : i.blockedBy)), taken = new Set(batch.map((b) => b.key));
  return mine.filter((i) => inLand(i) && !taken.has(i.identifier)).map((i) => {
    const key = i.identifier, wait = landWait(i, statusOf, running);
    const priority = i.labels.includes('land-first') ? 'land-first' :
      i.properties?.['defect-signature']?.trim() && blocked.has(key) ? 'unblocks' : '';
    return { key, wait, priority };
  }).sort((a, b) => order.indexOf(a.priority) - order.indexOf(b.priority));
}
export const landRefresh = (now, failures) => now + (failures === 1 ? 10000 : 60000);
export const landBaseChanged = (tips, base) => !!(tips?.[0] && base && tips[0] !== base);
export const staleGateAction = (active, expected, cwd) => !active ? 'rebuild' : expected && expected === cwd ? 'stop' : 'wait';
export const redBranch = (l, rejected) => rejected ? null : l.batch[l.r - 1] ?? null;
// An issue the queue landed at branch tip `landed`, whose worktree is `ahead` commits past it once its run has ended:
// the comment that reopens it (the work would go with the worktree), or null to let the worktree go.
export const lateWork = (landed, ahead, base, branch) => (!landed || !ahead ? null : `Bridge: \`${branch}\` landed, but this ` +
  `issue's worktree has ${ahead} commit${ahead > 1 ? 's' : ''} after \`${landed.slice(0, 10)}\` (made after the hand-off) that are not on ` +
  `\`${base}\`. Rebase them onto \`origin/${base}\`, push the branch, then hand it over again: status \`in_review\` with the label \`${CFG.landLabel}\`.`);
// A branch that does not merge onto the base + the batch's branches before it, but does onto the base alone, waits for the
// next batch (those branches will be on the base by then, or back with their agents) instead of going back to its agent,
// who could not rebase onto branches that have not landed yet.
export const landDefer = (alone, before) => before > 0 && alone;
// A running batch may land any prefix. An early return is safe only if no possible prefix, including the ready branches before the issue, can take it.
export function landMergePreflight(base, tips, ready, merge) {
  const pending = [...new Set([base, ...tips])];
  return ready.flatMap(({ key, tip }) => {
    if (!tip) return [];
    const candidates = pending.map((head) => merge(head, tip));
    candidates.forEach(({ head }, n) => { if (head) pending[n] = head; });
    if (candidates.every(({ conflict }) => conflict)) {
      const { conflict } = merge(base, tip);
      if (conflict) return [{ key, conflict }];
    }
    return candidates.some(({ conflict }) => conflict) ? [{ key }] : [];
  });
}
// Start a batch now? `ready` issues wait, the oldest for `waited` seconds. While another issue of the project is in work
// (`busy`), its branch may come within `hold` seconds and share the gate: wait, unless `max` are ready already.
export const landDue = (ready, waited, busy, hold = 0, max = 5) => ready > 0 && (!busy || ready >= max || waited >= hold);
// The bisect over a batch of n branches merged one after another: prefix k = the base plus the first k of them. g = the
// longest prefix known green (0 = the base itself), r = the shortest known red (n + 1 = none). After prefix k came out ok
// or not -> the next state; k = null once settled: prefix g lands, and branch r, if r <= n, is the one that turns it red.
// The first run is the whole batch under the full gate; the later ones run landCmd().
export function probe(s, ok) {
  const g = ok ? s.k : s.g, r = ok ? s.r : s.k;
  return { ...s, g, r, k: r - g > 1 ? Math.floor((g + r) / 2) : null };
}
// A red preflight has not run the remaining stages. Only a batch that reached the full gate may use stage-only probes.
const LAND_PREFLIGHT_START = 'baton: starting land preflight', LAND_PREFLIGHT_PASS = 'baton: land preflight passed';
function failedLandPreflight(out) {
  const lines = out.split('\n');
  return lines.includes(LAND_PREFLIGHT_START) && !lines.includes(LAND_PREFLIGHT_PASS);
}
export const landStages = (land, out) => land.bisect && !failedLandPreflight(out) ? redStages(out, land.failed) : [];
export function landCmd(land, stages = []) {
  const cmd = stages.length && land.bisect
    ? stages.map((st) => `(BATON_STAGE='${st.replace(/'/g, "'\\''")}'; export BATON_STAGE\n${land.bisect}\n)`).join(' && ')
    : land.cmd;
  return land.preflight ? `printf '%s\\n' '${LAND_PREFLIGHT_START}' && (${land.preflight}\n) && printf '%s\\n' '${LAND_PREFLIGHT_PASS}' && (${cmd}\n)` : cmd;
}
// The comment on an issue the land queue sends back to its agent.
export const bounced = (base, why, text = '') => `Bridge: not landed: ${why}. Fix it in this issue (the branch is still yours: ` +
  `merge or rebase onto \`origin/${base}\` if needed), push, then hand it over again: status \`in_review\` with the label \`${CFG.landLabel}\`.` +
  (text ? `\n\nThe gate's last output:\n\n\`\`\`\n${text}\n\`\`\`` : '');

// ---- runs: one detached agent process per issue; state/runs.json = { KEY: { pid, agent, session, wt, n, total, pos, heard } } ----
const RUNS = `${DIR}/runs.json`;
const loadRuns = () => try_(() => JSON.parse(readFileSync(RUNS, 'utf8'))) ?? {};
const saveRuns = (runs) => writeFileSync(RUNS, JSON.stringify(runs));
const alive = (r) => !!r?.pid && try_(() => process.kill(r.pid, 0)) === true;
function loadAgents() {
  const dirs = [resolve(ROOT, 'agents'), resolve(ROOT, CFG.agents ?? 'local/agents')].filter(existsSync);
  const all = dirs.flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(`${d}/${f}`, 'utf8'))));
  return agentProfiles(all, CFG.provider, CFG.orchestrator);
}

// The local checkout the issue worktrees hang off: the configured one (p.path), else baton's own clone.
function source(p) {
  if (p.path) return resolve(ROOT, p.path);
  const dir = `${DIR}/src/${p.repo.replace('/', '__')}`;
  if (!existsSync(dir)) run('git', ['clone', '-q', `https://github.com/${p.repo}.git`, dir]);
  return dir;
}
const wtDir = (p, src, name) => resolve(p.worktrees ? resolve(ROOT, p.worktrees) : `${src}.wt`, name);
// A new detached worktree. With extensions.worktreeConfig on, a linked worktree inherits core.worktree from the common
// config (a submodule's has one), relative to its own git dir: git would then work on the module's git dir, not on `wt`.
// With the extension off git ignores that value there and `config --worktree` refuses to run, so there is nothing to do.
export function addTree(src, wt, ref) {
  const get = (...a) => try_(() => run('git', ['-C', src, 'config', '--local', ...a]));
  run('git', ['-C', src, 'worktree', 'add', '-q', '--detach', wt, ref]);
  if (get('--get', 'core.worktree') && get('--type=bool', '--get', 'extensions.worktreeConfig') === 'true')
    run('git', ['-C', wt, 'config', '--worktree', 'core.worktree', wt]);
}
// null = p.setup failed: no worktree is left (the next attempt makes and prepares a new one) and the issue waits for a human.
function worktree(p, key) { // detached at origin/<base>; the agent creates or checks out its own branch
  const src = source(p), wt = wtDir(p, src, key), git = (...a) => run('git', ['-C', src, ...a]);
  if (existsSync(wt)) return { wt, reuse: true };
  git('fetch', '-q', 'origin'); git('worktree', 'prune');
  addTree(src, wt, `origin/${p.base}`);
  const err = setup(p, key, wt, src);
  if (err == null) return { wt, reuse: false };
  try_(() => git('worktree', 'remove', '--force', wt)); rmSync(wt, { recursive: true, force: true });
  comment(key, `Bridge: the project's \`setup\` command failed in the new worktree, so no agent was started. Its last output:\n\n\`\`\`\n${err}\n\`\`\``);
  relabel(key, 'add', CFG.humanLabel);
  log(null, 'setup failed', key, err.split('\n').pop());
  return null;
}
// The processes still running in a worktree (cwd inside it, or a path into it on the command line): an agent's background
// commands and dev servers leave its process group, so they outlive it. SIGTERM, then SIGKILL after `graceMs`; returns the count.
export function reap(wt, graceMs = 3000) {
  const root = try_(() => realpathSync(wt)) ?? wt, inside = (x) => [root, wt].some((r) => x === r || x.includes(`${r}/`));
  const scan = () => readdirSync('/proc').filter((d) => /^\d+$/.test(d) && +d !== process.pid).map(Number).filter((pid) =>
    try_(() => inside(readlinkSync(`/proc/${pid}/cwd`))) || try_(() => readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').some(inside)));
  const kill = (sig) => scan().map((pid) => try_(() => process.kill(pid, sig)));
  const n = kill('SIGTERM').length, end = Date.now() + graceMs;
  while (n && scan().length && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); // a zombie has no cwd: it drops out
  kill('SIGKILL');
  return n;
}
// The branch a worktree has checked out (`git symbolic-ref -q HEAD`), if it is the agent's own: never the base, never detached.
export const ownBranch = (ref, base) => { const b = ref?.trim().replace(/^refs\/heads\//, ''); return b && b !== ref?.trim() && b !== base ? b : null; };
// The issue's worktree, its processes and its session are gone; pushed work stays on its branch. Returns log words.
// The worktree's local branch goes with it once origin/<base> contains it (it lives in the shared checkout, so it would pile up).
function forget(p, key, runs) {
  const r = runs[key];
  observeTime(key, r);
  if (r?.usage && r.from != null && !alive(r)) finishRunOutput(key, r);
  const wt = runs[key]?.wt, killed = wt ? reap(wt) : 0, git = (...a) => run('git', ['-C', source(p), ...a]);
  if (runs[key]?.watch) try_(() => H('tab', 'close', runs[key].watch));
  if (wt) {
    const b = ownBranch(try_(() => run('git', ['-C', wt, 'symbolic-ref', '-q', 'HEAD'])), p.base);
    try_(() => git('worktree', 'remove', '--force', wt)); rmSync(wt, { recursive: true, force: true });
    if (b) try_(() => (git('fetch', '-q', 'origin', p.base), git('merge-base', '--is-ancestor', b, `origin/${p.base}`), git('branch', '-q', '-D', b)));
  }
  rmSync(inbox(key), { force: true });
  rmSync(issueContext(key), { recursive: true, force: true });
  delete runs[key]; saveRuns(runs);
  return killed ? ['killed', killed] : [];
}
// The Claude Code transcript of the run's session, if that session ever started (a run that died before it has nothing to resume).
function sessionFile(r, root = `${process.env.CLAUDE_CONFIG_DIR ?? `${homedir()}/.claude`}/projects`) {
  return try_(() => readdirSync(root).map((d) => `${root}/${d}/${r.session}.jsonl`).find(existsSync));
}
// cfg.herdr: the issue's tab (label = its key) in the workspace labelled cfg.herdr.workspace of the default Herdr session,
// running the live view of its log. Made on the issue's first run, made again if it was closed, closed with the issue.
function watchTab(key, r) {
  if (r.watch && try_(() => H('tab', 'get', r.watch))) return;
  const label = CFG.herdr.workspace ?? 'baton-agents';
  const ws = (H('workspace', 'list').workspaces.find((w) => w.label === label) ?? H('workspace', 'create', '--label', label, '--no-focus').workspace).workspace_id;
  const made = H('tab', 'create', '--workspace', ws, '--cwd', ROOT, '--label', key, '--no-focus');
  r.watch = made.tab.tab_id;
  H('pane', 'run', made.root_pane.pane_id, `BATON_CONFIG='${CFG_FILE}' node watch.mjs ${key}`);
}
// Refresh outside the scheduler tick. All providers put the prompt last, including agy's --print= form.
// exec keeps the tracked PID and passes the original CLI arguments without shell interpolation.
export function withGuidance(command, base) {
  const script = fileURLToPath(new URL('./scripts/project-guidance.mjs', import.meta.url));
  const launch = 'policy=$("$1" "$2" "$3") || policy="Project guidance refresh failed. Verify current project rules."\n' +
    'prompt=$4\nshift 4\nexec "$@" "$prompt\n\n$policy"';
  return ['/bin/sh', '-c', launch, 'baton-guidance', process.execPath, script, base, command.at(-1), ...command.slice(0, -1)];
}
function start(p, i, runs, a, agents, request) {
  const r = runs[i.identifier] ??= { n: 0 }, handed = !sameAssignment(r, a, i);
  const { session, workerSession } = runSession(r, a);
  const first = !session || (a.provider === 'claude' && !sessionFile({ session }));
  const consulted = isWorker(a.name) && r.agent === 'advisor' ? r.advisorRequest : null;
  if (handed) Object.assign(r, { agent: a.name, n: 0 });
  r.provider = a.provider;
  r.model = a.model;
  r.effort = agentEffort(a);
  r.session = first ? (a.provider === 'claude' ? randomUUID() : null) : session;
  if (workerSession) r.workerSession = workerSession; else delete r.workerSession;
  if (request) r.advisorRequest = request.id; else delete r.advisorRequest;
  const tree = r.wt ? { wt: r.wt, reuse: true } : worktree(p, i.identifier);
  if (!tree) { delete runs[i.identifier]; i.labels.push(CFG.humanLabel); return; } // parked on the next tick
  r.wt = tree.wt;
  const contextDir = a.name === 'advisor' ? undefined : issueContext(i.identifier);
  const contextFile = contextDir ? `${contextDir}/checkpoint.md` : undefined;
  if (contextDir) mkdirSync(contextDir, { recursive: true, mode: 0o700 });
  const checkpoint = contextFile ? try_(() => readCheckpoint(contextFile)) ?? '' : '';
  const prompt = runPrompt(a, p, i, first, request, consulted, agents, checkpoint, handed ? null : r.retry);
  if (contextDir) r.checkFile = `${contextDir}/checks-${randomUUID()}.jsonl`;
  mkdirSync(`${DIR}/logs`, { recursive: true });
  // A new run checks existing comments itself; the inbox is for what comes while it runs (listen()).
  const last = try_(() => tj('comment', 'list', i.identifier, '--limit', '1')); // null: this run hears nothing new
  r.heard = last && Math.max(0, ...last.map((c) => c.id)); rmSync(inbox(i.identifier), { force: true });
  const logFile = `${DIR}/logs/${i.identifier}.log`, out = openSync(logFile, 'a');
  r.pos ??= statSync(logFile).size; // an earlier life of this issue (before a fresh restart) is already forwarded
  r.from = statSync(logFile).size; // where this run's part of the log starts (limitedUntil)
  if (a.provider === 'codex') r.usage = usageCall(a.name, a.model, a.codexEffort); else delete r.usage;
  const guidance = a.provider !== 'claude' && a.name !== 'advisor' ? `\nCheck for new comments with lific comment list ${i.identifier} --limit 10 before handing off or closing. Page back if needed.` : '';
  const command = runCommand(a, r.session, first, HOOKS, prompt + guidance, CFG.agent, contextDir);
  const [bin, ...args] = tree.reuse ? withGuidance(command, p.base) : command;
  observeTime(i.identifier, r, a.name === 'advisor' ? 'advisor' : 'worker');
  const child = spawn(bin, args, { cwd: r.wt, detached: true, stdio: ['ignore', out, out],
    env: agentEnv(process.env, { LIFIC_URL: CFG.lific.url, PATH: agentPath(`${DIR}/bin`, r.wt, process.env.PATH), BATON_INBOX: inbox(i.identifier),
      BATON_ISSUE: i.identifier, BATON_RUN: runMark(i.identifier, (r.total ?? 0) + 1), BATON_CONTEXT_FILE: contextFile, BATON_CHECK_FILE: r.checkFile }) });
  closeSync(out);
  child.on('error', (e) => log(null, 'run failed', i.identifier, e.message));
  if (CFG.herdr) try { watchTab(i.identifier, r); } catch (e) { log('herdr', 'herdr tab failed', e.message.split('\n')[0]); }
  child.unref(); r.pid = child.pid; delete r.retry; r.n++; r.total = (r.total ?? 0) + 1; // n restarts at every hand-off, review or park; total names the run
  saveRuns(runs); // persist right away: a later throw in this tick must not orphan the process
  log(null, 'run', i.identifier, `#${r.total}`, a.name, first ? 'new session' : 'resumed', `pid ${r.pid}`, r.wt);
}
function finishRunOutput(key, r) {
  const log = try_(() => readFileSync(`${DIR}/logs/${key}.log`));
  const output = log?.subarray(r.from).toString('utf8') ?? '';
  if (r.usage) {
    const resumed = !!r.session;
    const history = resumed ? log?.subarray(0, r.from).toString('utf8') : '';
    noteUsage('call', { ...r.usage, issue: key, run: r.total, tokenScope: 'call', ...codexUsage(output, history, resumed) });
  }
  return output;
}
// The tracker's run log of an issue = the readable part of its agent log, forwarded once per tick.
function forward(runs) {
  for (const [key, r] of Object.entries(runs)) {
    const f = `${DIR}/logs/${key}.log`;
    if (!existsSync(f) || statSync(f).size <= (r.pos ?? 0)) continue;
    const { pos, out } = tail(readFileSync(f), r.pos ?? 0), [bin, args] = LIFIC();
    if (out.length && try_(() => execFileSync(bin, [...args, 'issue', 'log', 'add', key, `--source=run ${r.total}`], { input: out.join('\n'), stdio: ['pipe', 'pipe', 'pipe'] })) == null) continue;
    r.pos = pos; saveRuns(runs);
  }
}
// Comments people add while an agent runs go to its inbox (state/inbox/<KEY>); the run's hook (inboxHook) hands them to
// the model after its next tool call, or keeps it from ending its turn before it has read them.
const inbox = (key) => `${DIR}/inbox/${key}`;
const issueContext = (key) => `${DIR}/context/issue-${encodeURIComponent(key)}`;
function listen(runs) {
  for (const [key, r] of Object.entries(runs).filter(([, x]) => x.heard != null && alive(x))) {
    const cs = try_(() => tj('comment', 'list', key, '--limit', '50'));
    if (!cs) continue;
    const { since, said } = news(cs, r.heard, runMark(key, r.total));
    if (since === r.heard) continue;
    if (said.length) {
      mkdirSync(`${DIR}/inbox`, { recursive: true });
      appendFileSync(inbox(key), said.map((c) => `New comment on ${key} while you work; read it now, it may change your task.\n${c}\n\n`).join(''));
      log(null, 'tell', key, said.length, said.length > 1 ? 'comments' : 'comment');
    }
    r.heard = since; saveRuns(runs);
  }
}
function restartFresh(p, i, runs) {
  const killed = forget(p, i.identifier, runs);
  const hasRequest = i.properties?.['advisor-request'] != null;
  relabel(i.identifier, 'remove', CFG.freshLabel, ...(hasRequest ? ['--unset=advisor-request'] : []));
  if (hasRequest) delete i.properties['advisor-request'];
  i.labels = i.labels.filter((l) => l !== CFG.freshLabel);
  log(null, 'fresh', i.identifier, 'next run starts with a new session and worktree', ...killed);
}

// argv of a one-shot model call (footprint, orchestrator): no tools and no MCP servers, so the one turn is the answer.
// With tools the model may spend it on a look around and `claude -p` exits 1 with "Reached max turns".
const agyOneShotSettings = JSON.stringify({ agentMode: '', toolPermission: 'strict',
  permissions: { deny: ['command(*)', 'write_file(*)', 'read_file(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)'] } });
export const oneShot = (model, effort) => ['-p', '--model', model, ...effortFlag(effort), '--max-turns', '1', '--tools', '', '--strict-mcp-config'];
export const codexOneShot = (model, effort, answer) => ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--ignore-user-config',
  '--disable', 'shell_tool', '--disable', 'multi_agent', '--disable', 'apps', '--disable', 'view_image', '--disable', 'goals',
  '-c', 'web_search="disabled"', ...codexStandard, ...effortFlag(effort), ...(model ? ['--model', model] : []),
  ...(answer ? ['--json', '--output-last-message', answer] : []), '-'];
export const agyOneShot = (model, effort) => ['--input-format', 'text', '--output-format', 'text', '--disable-slash-commands',
  '--print-timeout', '120s', '--settings', agyOneShotSettings, ...(model ? ['--model', model] : []), ...effortFlag(effort)];
function ask(provider, model, prompt, effort, role) {
  const opts = { input: prompt, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] };
  if (provider === 'claude') return execFileSync('claude', oneShot(model, effort), opts);
  // Scheduling prompts contain the context they need. Keep checkout instructions and project MCP servers out.
  const cwd = mkdtempSync(resolve(tmpdir(), 'baton-plan-'));
  try {
    const settings = { ...opts, cwd, timeout: 120_000 };
    if (provider === 'agy') return execFileSync('agy', agyOneShot(model, effort), settings);
    const answer = resolve(cwd, 'answer'), call = usageCall(role, model, effort);
    let output = '';
    try { output = execFileSync('codex', codexOneShot(model, effort, answer), settings); }
    catch (e) { output = e.stdout?.toString() ?? ''; throw e; }
    finally { noteUsage('call', { ...call, ...codexUsage(output) }); }
    return try_(() => readFileSync(answer, 'utf8')) ?? '';
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
function estimateFootprint(p, i, o) {
  const files = repoMap(gh('api', `repos/${p.repo}/git/trees/${p.base}?recursive=1`, '-q', '.tree[].path').split('\n'));
  const provider = o?.provider ?? providerFor(CFG.provider, CFG.orchestrator ?? 'orchestrator', CFG.orchestrator);
  const effort = provider === 'claude' ? undefined : agentEffort(o);
  return ask(provider, provider === 'claude' ? 'haiku' : o?.model, footprintPrompt(p, i, files), effort, 'footprint');
}

// One model call, no tools: the model and extra guidance come from the orchestrator agent `o` (agents/orchestrator.json).
function orchestrate(projects, issues, waiting, agents, o, runs, statusOf, room) {
  const repo = (i) => projects[i.project_id].repo;
  const rules = [...new Set(waiting.map((i) => projects[i.project_id]))].map((p) => `## ${p.repo}\n` +
    (try_(() => gh('api', `repos/${p.repo}/contents/AGENTS.md?ref=${p.base}`, '-H', 'Accept: application/vnd.github.raw'))?.slice(0, 8000) ?? '(no AGENTS.md)'));
  const line = (i) => `- ${i.identifier} [${repo(i)}] ${i.status}${i.agent && !CLOSED.includes(i.status) ? `, held by ${i.agent}` : ''}${i.blockedBy?.length ? `, blocked-by ${i.blockedBy}` : ''}: ${i.title}`;
  const closed = Object.values(projects).flatMap((p) => tj('issue', 'list', '-p', p.key, '--status', 'done', '--limit', '100'))
    .sort((a, b) => a.updated_at.localeCompare(b.updated_at)).slice(-15);
  const inWork = CFG.maxWave - room;
  const prompt = `You are the orchestrator of a team of coding agents. ${inWork ? `${inWork} task(s) are in work right now (in_progress under Other open tasks)` : 'Nothing is running right now'}; ` +
    `${room} slot(s) are free. Decide which of the WAITING tasks start now, in parallel, at most ${room}, and which agent takes each. ` +
    'Start a task only if it makes sense now: leave out one that logically follows another waiting or unfinished task, or would ' +
    'collide with one in work or one you start. Starting nothing is a valid answer.\n' +
    'Every WAITING task has already passed the scheduler\'s own checks: all its blockers are closed (they are listed with their ' +
    'status) and its footprint overlaps no task that is in work, unless its footprint line says `(overlaps …)`: its project lets ' +
    'such tasks run together. Prefer earlier, disjoint tasks, then fill idle slots with overlapping work. Omit a collision ' +
    'only if it would redo or undo the other task\'s work. Do not check these two again from descriptions or comments: ' +
    'text that says a task still waits for a closed task is out of date. A closed task is finished and nothing collides with it.\n\n' +
    `# Agents\n${agents.map((a) => `- ${a.name}: ${a.description || '(no description)'}`).join('\n')}\n\n` +
    `# Project rules\n${rules.join('\n\n')}\n\n` +
    `# WAITING (resumptions first, then disjoint work, then overlap fallback, each in board order)\n${waiting.map((i) => offered(i, repo(i), runs[i.identifier], statusOf)).join('\n\n')}\n\n` +
    `# Other open tasks\n${issues.filter((i) => !waiting.includes(i)).map(line).join('\n') || '-'}\n\n` +
    `# Recently closed\n${closed.map(line).join('\n') || '-'}\n\n` +
    (o.instructions ? `# Maintainer's guidance\n${o.instructions}\n\n` : '') +
    'Reply with ONLY these lines, no other text: `<KEY> <agent name>` for each task to start. For a WAITING task you leave out ' +
    'because it must wait for another open task, add `<KEY> after <OTHER KEY>: <why>`: OTHER becomes its blocker and it is not ' +
    'offered until OTHER closes. For a possible duplicate of another open task use `<KEY> duplicate <OTHER KEY>: <why>`. ' +
    'A linked duplicate marked cancelled is resolved, even if an older comment asks for a decision about it. ' +
    'For a separate human decision about an obsolete or unclear task, use `<KEY> human: <why>`. Use the duplicate form for all suspected duplicates. ' +
    'If you start nothing and add no such line, reply with one line saying why.';
  return ask(o.provider, o.model || (o.provider === 'claude' ? 'sonnet' : null), prompt, agentEffort(o), 'orchestrator');
}

// ---- p.milestone: one job at a time per project, detached under `timeout`: the milestone in a clean worktree at
// origin/<base>, then p.milestone.bisect once per red stage; each red stage = one todo issue. Logs in state/milestones/,
// state in state/milestones.json = { <project key>: { sha, good, tried, green, filed, wt, pid, log, mlog, stage, queue } }. ----
const MS = `${DIR}/milestones.json`, fetched = {}; // fetched: project key -> when origin was last fetched for it
// A detached job (a milestone, a bisect, a land gate) in the worktree m.wt, under `timeout sec`: its output goes to `log`, its exit code to `<log>.exit`.
function job(m, src, cmd, file, sec = 2400, extra = {}) {
  mkdirSync(dirname(file), { recursive: true });
  m.log = file; rmSync(`${m.log}.exit`, { force: true });
  const out = openSync(m.log, 'w'), child = spawn('sh', ['-c', 'timeout -k 30 "$0" sh -c "$1"; echo $? > "$2"', String(sec), cmd, `${m.log}.exit`],
    { cwd: m.wt, detached: true, stdio: ['ignore', out, out], env: { ...process.env, BATON_SOURCE: src, BATON_ISSUE: 'milestone', ...extra } });
  child.unref(); m.pid = child.pid;
}
function dropTree(m, src) {
  if (!m.wt) return;
  reap(m.wt); try_(() => run('git', ['-C', src, 'worktree', 'remove', '--force', m.wt])); rmSync(m.wt, { recursive: true, force: true });
}
// A job ended: file what it found, start the next bisect or drop the worktree.
function settle(p, m, src) {
  const read = (f) => try_(() => readFileSync(f, 'utf8')) ?? '', out = read(m.log), code = Number(read(`${m.log}.exit`).trim() || NaN);
  const file = (stage, c, text, logs) => {
    const { title, description } = fixIssue(p, m.sha, stage, c, text, logs);
    const k = tj('issue', 'create', '--project', p.key, '--status=todo', `--title=${title}`, `--description=${description}`, ...(stage ? [] : [`--labels=${CFG.humanLabel}`])).identifier;
    m.filed.push(k); log(null, 'milestone', p.key, 'filed', k, stage ?? `exit ${code}`);
  };
  m.pid = null;
  if (m.stage == null) {
    m.mlog = m.log;
    if (code === 0) { m.green = m.sha; log(null, 'milestone', p.key, 'green', m.sha.slice(0, 10)); } else {
      m.queue = redStages(out, p.milestone.failed);
      log(null, 'milestone', p.key, 'red', m.sha.slice(0, 10), `exit ${code}`, m.queue.join(', ') || 'no red stage');
      if (!m.queue.length) file(null, null, out.split('\n').slice(-40).join('\n').slice(-3000), [m.log]);
      else if (!p.milestone.bisect || !m.good) m.queue = (m.queue.forEach((s) => file(s, null, excerpt(out, s), [m.log])), []);
    }
  } else file(m.stage, culprit(out, (sha) => try_(() => run('git', ['-C', src, 'log', '-1', '--format=%s', sha]))), excerpt(read(m.mlog), m.stage), [m.mlog, m.log]);
  if (m.queue?.length) {
    m.stage = m.queue.shift();
    job(m, src, p.milestone.bisect, `${DIR}/milestones/${p.key}-bisect-${m.queue.length}.log`, p.milestone.timeoutSec, { BATON_STAGE: m.stage, BATON_BAD: m.sha, BATON_GOOD: m.good ?? '' });
    log(null, 'milestone', p.key, 'bisect', m.stage, `pid ${m.pid}`);
  } else { m.stage = null; dropTree(m, src); }
}
function milestones(projects, idle, statusOf) {
  const ms = try_(() => JSON.parse(readFileSync(MS, 'utf8'))) ?? {}, save = () => writeFileSync(MS, JSON.stringify(ms));
  for (const p of Object.values(projects).filter((x) => x.milestone)) {
    const m = ms[p.key] ??= {}, src = source(p), git = (...a) => try_(() => run('git', ['-C', src, ...a]));
    if (m.pid) { if (!alive(m)) { settle(p, m, src); save(); } continue; }
    if (!idle(p) || Date.now() - (fetched[p.key] ?? 0) < 60000) continue;
    fetched[p.key] = Date.now(); git('fetch', '-q', 'origin');
    const head = git('rev-parse', `origin/${p.base}`), green = p.milestone.tag ? git('rev-parse', '-q', '--verify', `refs/tags/${p.milestone.tag}^{commit}`) : m.green;
    const since = m.tried ?? green, merges = since && head ? git('log', '--merges', '--format=%s', `${since}..${head}`) : null;
    if (!milestoneDue(true, head, green, m.tried, (m.filed ?? []).some((k) => !CLOSED.includes(statusOf(k))),
      landedWork(merges == null ? null : merges.split('\n').filter(Boolean)))) continue;
    Object.assign(m, { sha: head, good: green, tried: head, filed: [], queue: [], stage: null, wt: wtDir(p, src, '_milestone') });
    dropTree(m, src); git('worktree', 'prune'); addTree(src, m.wt, head);
    job(m, src, p.setup ? `(${p.setup}\n) && ${p.milestone.cmd}` : p.milestone.cmd, `${DIR}/milestones/${p.key}-milestone.log`, p.milestone.timeoutSec);
    log(null, 'milestone', p.key, 'run', head.slice(0, 10), green ? `${p.milestone.tag ?? 'green'} at ${green.slice(0, 10)}` : 'no green commit yet', `pid ${m.pid}`);
    save();
  }
}

// ---- p.land: the merge queue, one batch at a time per project. An agent hands its finished branch over (status in_review,
// label cfg.landLabel, property `branch`) instead of merging it; baton merges every ready branch of the project, in board
// order, onto origin/<base> in a clean worktree <worktrees>/_land (`--no-ff`, the subject names the issue), runs p.land.cmd
// once on the whole batch and pushes it. Red: probe() bisects the batch's prefixes; the longest green one lands, the branch
// that turns it red goes back to its agent with the output, the ones after it wait for the next batch. A branch that is
// missing or does not merge goes back at once. Logs in state/lands/, state in state/lands.json =
// { <project key>: { batch: [{ key, branch }], tips: [sha per prefix], g, r, k, stages, logs, wt, pid, log } }. ----
const LANDS = `${DIR}/lands.json`;
const landPreflights = new Map();
const remoteBase = (p) => ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${p.base}`];
function preflightMerges(p, src, ready, l, fresh = false) {
  const tips = l.tips ?? [];
  if (!tips.length && !ready.length) { delete l.preview; return; }
  const cache = landPreflights.get(p.key) ?? {};
  landPreflights.set(p.key, cache);
  const branches = p.land.mergePreflight ? ready.map((i) => ({ key: i.identifier, branch: i.properties?.branch?.trim() })) : [];
  const request = JSON.stringify([tips, branches]), logKey = `landpreflight${p.key}`;
  const git = (...a) => run('git', ['-C', src, ...a]), refs = fresh ? 'refs/remotes/origin' : 'refs/baton/land-preflight';
  // Keep the network off the tick and leave origin/<base> alone while the gate selects stages.
  if (!fresh && !cache.busy && (cache.request !== request || Date.now() >= cache.nextFetch)) {
    Object.assign(cache, { request, busy: true, fetched: false });
    const args = branches.length ? ['fetch', '-q', '--atomic', '--prune', '--no-tags', '--no-auto-gc', '--no-recurse-submodules',
      '--no-write-fetch-head', '--refmap=', 'origin', `+refs/heads/*:${refs}/*`] : remoteBase(p);
    execFile('git', ['-C', src, ...args], { timeout: 15000 }, (err, out) => {
      if (!err && !branches.length) cache.base = out.split('\t')[0];
      cache.busy = false;
      cache.fetched = !err;
      cache.failures = err ? (cache.failures ?? 0) + 1 : 0;
      cache.nextFetch = landRefresh(Date.now(), cache.failures);
      if (err) log(logKey, 'land', p.key, 'merge preflight unavailable', err.killed ? 'fetch timeout' : err.message.split('\n')[0]);
    });
  }
  if (!fresh && !cache.fetched) { l.preview = { state: cache.busy ? 'fetching' : 'fetch failed, retry pending' }; return; }
  let signature, findings;
  try {
    const ref = (branch) => `${refs}/${branch}^{commit}`;
    const base = branches.length ? git('rev-parse', '--verify', ref(p.base)) : cache.base;
    if (landBaseChanged(tips, base)) return base;
    if (!branches.length) { delete l.preview; return; }
    const pending = branches.map((b) => ({ ...b, tip: b.branch && try_(() => git('rev-parse', '--verify', ref(b.branch))) }));
    const prefixes = tips.slice(1);
    signature = JSON.stringify([base, prefixes, pending]);
    if (signature === cache.signature) { l.preview = cache.preview; return; }
    l.preview = { state: 'checked', missing: pending.filter((b) => !b.tip).map((b) => b.key) };
    const results = new Map();
    findings = landMergePreflight(base, prefixes, pending, (head, tip) => {
      const key = `${head} ${tip}`;
      if (results.has(key)) return results.get(key);
      let result;
      try {
        const tree = git('merge-tree', '--write-tree', '--name-only', head, tip).split('\n')[0];
        result = { head: git('-c', 'user.name=Baton', '-c', 'user.email=baton@localhost', 'commit-tree', '--no-gpg-sign', tree, '-p', head, '-p', tip, '-m', 'Land merge preflight') };
      } catch (e) {
        const conflict = e.stdout?.trim();
        const details = conflict?.split('\n').slice(1).join('\n').trim();
        if (e.status !== 1 || !details) throw e;
        result = { conflict: details };
      }
      results.set(key, result);
      return result;
    });
  } catch (e) { l.preview = { state: 'unavailable' }; log(logKey, 'land', p.key, 'merge preflight unavailable', e.message.split('\n')[0]); return; }
  seen.delete(logKey);
  for (const { key, conflict } of findings) {
    const i = ready.find((x) => x.identifier === key);
    if (conflict) bounce(p, i, `merge preflight: \`${i.properties.branch.trim()}\` does not merge cleanly onto \`origin/${p.base}\``, conflict.slice(0, 1500));
    else log(`landpreflight${key}`, 'land', key, 'merge preflight conflicts with a queued prefix; recheck at landing');
  }
  l.preview.conflicts = findings.map(({ key }) => key);
  l.queue = l.queue.filter((x) => !findings.some((f) => f.key === x.key && f.conflict));
  if (!findings.some((f) => f.conflict)) Object.assign(cache, { signature, preview: l.preview });
}
// The issue goes back to the agent that holds it (active again, so its footprint stays reserved): the run resumes and reads why.
function bounce(p, i, why, text) {
  comment(i.identifier, bounced(p.base, why, text));
  try_(() => relabel(i.identifier, 'remove', CFG.landLabel));
  t('issue', 'update', i.identifier, '--status=active'); i.status = 'in_progress';
  log(null, 'land', p.key, 'back', i.identifier, why.split('\n')[0].slice(0, 200));
}
function landTry(p, l, src) {
  const stages = l.k < l.batch.length ? l.stages ?? [] : [];
  const cmd = `git checkout -q --detach ${l.tips[l.k]} && ${p.setup ? `(${p.setup}\n) && ` : ''}${landCmd(p.land, stages)}`;
  l.started = Date.now();
  job(l, src, cmd, (l.logs[l.k] = `${DIR}/lands/${p.key}-${l.k}.log`), p.land.timeoutSec, { BATON_ISSUE: 'land' });
  log(null, 'land', p.key, 'gate', l.batch.slice(0, l.k).map((b) => b.key).join(','), ...(stages.length ? [`stages ${stages.join(', ')}`] : []), `pid ${l.pid}`);
}
// Returns the keys of the projects with a batch in work: the milestone waits for them.
function lands(projects, issues, byKey, statusOf, runs) {
  const running = (k) => alive(runs[k]);
  const ls = try_(() => JSON.parse(readFileSync(LANDS, 'utf8'))) ?? {};
  const save = () => { writeFileSync(LANDS + '.tmp', JSON.stringify(ls)); renameSync(LANDS + '.tmp', LANDS); };
  for (const p of Object.values(projects).filter((x) => x.land)) {
    const l = ls[p.key] ??= {}, src = source(p), git = (...a) => run('git', ['-C', l.wt, ...a]);
    const mine = issues.filter((x) => projects[x.project_id] === p), max = p.land.max ?? 5;
    l.queue = landQueue(mine, issues, statusOf, running, l.pid ? l.batch : []);
    const candidates = () => l.queue.filter((x) => !x.wait).map((x) => byKey[x.key]);
    const waiting = candidates();
    if (l.pid) {
      const active = alive(l);
      if (!l.stale && active) l.stale = preflightMerges(p, src, waiting, l);
      if (!l.stale && !active) {
        // Recheck even on red: a stale failure must not start a bisect or return an issue.
        if (Date.now() < l.retryAt) { save(); continue; }
        const base = try_(() => execFileSync('git', ['-C', src, ...remoteBase(p)],
          { encoding: 'utf8', stdio: 'pipe', timeout: 15000 }).split('\t')[0]);
        if (!base) {
          l.retryAt = landRefresh(Date.now(), l.retryAt ? 2 : 1); save();
          log(`landbase${p.key}`, 'land', p.key, 'base unavailable, retry before settling'); continue;
        }
        delete l.retryAt;
        if (landBaseChanged(l.tips, base)) l.stale = base;
      }
      if (l.stale) {
        log(`landbase${p.key}`, 'land', p.key, 'base moved', l.tips[0].slice(0, 10), '->', l.stale.slice(0, 10), 'rebuild batch');
        save();
        // A persisted PID may have been reused. Only reap the verified land worktree.
        const expected = l.wt === wtDir(p, src, '_land') && try_(() => realpathSync(l.wt));
        const action = staleGateAction(active, expected, try_(() => readlinkSync(`/proc/${l.pid}/cwd`)));
        if (action === 'stop') reap(l.wt);
        if (action === 'rebuild') { dropTree(l, src); ls[p.key] = { seen: l.seen }; save(); }
        continue;
      }
      if (active) { save(); continue; }
      const read = (f) => try_(() => readFileSync(f, 'utf8')) ?? '', ok = read(`${l.log}.exit`).trim() === '0';
      if (l.k === l.batch.length) l.stages = ok ? [] : landStages(p.land, read(l.log)); // the whole batch's red stages
      Object.assign(l, probe(l, ok), { pid: null }); save(); // a throw below must not run this gate's verdict twice
      log(null, 'land', p.key, ok ? 'green' : 'red', l.batch.slice(0, ok ? l.g : l.r).map((b) => b.key).join(','));
      if (l.k != null) { landTry(p, l, src); save(); continue; }
      const landed = l.batch.slice(0, l.g), sha = l.tips[l.g];
      const rejected = landed.length && try_(() => git('push', '-q', 'origin', `${sha}:refs/heads/${p.base}`)) == null;
      if (rejected)
        log(null, 'land', p.key, 'push failed', `(origin/${p.base} moved?)`, landed.map((b) => b.key).join(','), 'wait for the next batch');
      else for (const b of landed) {
        t('issue', 'update', b.key, '--status=done'); if (byKey[b.key]) byKey[b.key].status = 'done';
        comment(b.key, `Bridge: landed on \`${p.base}\` at ${sha.slice(0, 10)}${landed.length > 1 ? `, in one gated batch with ${landed.filter((x) => x !== b).map((x) => x.key).join(', ')}` : ''}.`);
        if (runs[b.key] && b.tip) { runs[b.key].landed = b.tip; saveRuns(runs); } // checked against the worktree once the issue closes
        if (try_(() => git('push', '-q', 'origin', '--delete', b.branch)) == null) log(null, 'land', p.key, 'branch kept', b.branch, 'deleting it on origin failed');
        log(null, 'land', p.key, 'landed', b.key, sha.slice(0, 10));
      }
      const red = redBranch(l, rejected), i = red && byKey[red.key];
      if (i) {
        const out = read(l.logs[l.r]), preflightFailed = failedLandPreflight(out);
        const cmd = (preflightFailed && p.land.preflight) || p.land.cmd;
        const st = preflightFailed ? redStages(out, p.land.failed) : l.stages ?? [];
        bounce(p, i, `the gate \`${cmd}\` is red on \`${p.base}\` + ${l.batch.slice(0, l.r).map((b) => `\`${b.branch}\``).join(' + ')}` +
          (st.length ? ` (${st.map((x) => `\`${x}\``).join(', ')})` : '') + (l.r > 1 ? `, ${st.length ? 'those stages ' : ''}green without this branch` : '') + `. Log: ${l.logs[l.r]}`, out.split('\n').slice(-40).join('\n').slice(-3000));
      }
      dropTree(l, src); ls[p.key] = { seen: l.seen }; save(); continue;
    }
    // seen: key -> when it was first seen ready (kept across batches: an issue that waited out a gate goes in the next one at once).
    const ready = waiting.slice(0, max), now = Date.now();
    for (const { key, wait } of l.queue) if (wait)
      log(`land${key}`, 'land', key, 'waits for', wait === 'worker' ? 'its run to end' : wait);
    l.seen = Object.fromEntries(waiting.map((i) => [i.identifier, l.seen?.[i.identifier] ?? now])); save();
    if (!landDue(ready.length, (now - Math.min(now, ...Object.values(l.seen))) / 1000, mine.some((x) => x.status === 'in_progress' || running(x.identifier)), p.land.holdSec, max)) {
      if (p.land.mergePreflight) { preflightMerges(p, src, waiting, l); save(); }
      const held = ready.filter((i) => i.status === 'in_review');
      if (held.length) log(`land${p.key}`, 'land', p.key, 'hold', held.map((i) => i.identifier).join(','), `up to ${p.land.holdSec}s for the issues in work`);
      continue;
    }
    Object.assign(l, { wt: wtDir(p, src, '_land'), batch: [], tips: [], logs: {} });
    dropTree(l, src); run('git', ['-C', src, 'fetch', '-q', '--prune', 'origin']); run('git', ['-C', src, 'worktree', 'prune']);
    addTree(src, l.wt, `origin/${p.base}`);
    l.tips.push(git('rev-parse', 'HEAD'));
    for (const i of ready) {
      const branch = i.properties?.branch?.trim();
      let why = !branch ? 'the issue has no `branch` property (`lific issue update <KEY> --set branch=<name>`)'
        : !try_(() => git('rev-parse', '-q', '--verify', `origin/${branch}^{commit}`)) ? `origin has no branch \`${branch}\`` : null;
      if (!why) try { git('merge', '-q', '--no-ff', '-m', `Merge ${branch} (${i.identifier})`, `origin/${branch}`); } catch (e) {
        try_(() => git('merge', '--abort'));
        const alone = try_(() => git('merge-tree', '--write-tree', `origin/${p.base}`, `origin/${branch}`)) != null; // exit 1 = conflicts
        if (landDefer(alone, l.batch.length)) { log(null, 'land', i.identifier, 'next batch', `conflicts with ${l.batch.map((b) => b.key).join(',')}`); continue; }
        why = `\`${branch}\` does not merge cleanly onto \`origin/${p.base}\`${l.batch.length ? ` + ${l.batch.map((b) => `\`${b.branch}\``).join(' + ')} (they land before it)` : ''}:\n${(e.stdout || e.message).slice(-1500)}`;
      }
      if (why) { bounce(p, i, why); continue; }
      l.batch.push({ key: i.identifier, branch, tip: git('rev-parse', `origin/${branch}`) }); l.tips.push(git('rev-parse', 'HEAD'));
    }
    if (!l.batch.length) { dropTree(l, src); ls[p.key] = { seen: l.seen }; save(); continue; }
    Object.assign(l, { g: 0, r: l.batch.length + 1, k: l.batch.length });
    l.queue = landQueue(mine, issues, statusOf, running, l.batch);
    delete l.preview;
    // Reuse the batch fetch to check the rest of the queue before starting the expensive gate.
    if (p.land.mergePreflight) {
      const rest = candidates();
      if (rest.length) preflightMerges(p, src, rest, l, true);
    }
    landTry(p, l, src); save();
  }
  return new Set(Object.entries(ls).filter(([, l]) => l.pid).map(([k]) => k));
}

let last = { snap: null, refused: {}, empties: 0, at: 0 }; // the last wave: the issues it left, what stays refused, rounds in a row that started nothing, when
let limit = 0; // until when the usage limit holds every start (ms); a restart forgets it and learns it again from one cut-off run
function tick() {
  const runs = loadRuns(), profiles = team(loadAgents(), CFG.orchestrator), { o, agents } = profiles;
  sampleQuota(profiles);
  const NOTIFIED = `${DIR}/notified.json`, notified = try_(() => JSON.parse(readFileSync(NOTIFIED, 'utf8'))) ?? [];
  const listed = tj('project', 'list'), hidden = unseen(CFG.projects, listed.map((p) => p.name));
  if (hidden.length) log('unseen', 'unseen', hidden.join(', '), "not visible to baton's Lific user: add it as a member"); else seen.delete('unseen');
  const projects = Object.fromEntries(listed.filter((p) => CFG.projects[p.name])
    .map((p) => [p.id, Object.assign(CFG.projects[p.name], { key: p.identifier })]));
  // Every open status but backlog (= not ready yet: the human moves it to todo).
  const issues = Object.values(projects).flatMap((p) => ['todo', 'active', 'in_review'].flatMap((s) => tj('issue', 'list', '-p', p.key, '--status', s, '--limit', '100')))
    .map((i) => meta(tj('issue', 'get', i.identifier), notified)).sort(byBoard);
  const byKey = Object.fromEntries(issues.map((i) => [i.identifier, i]));
  const statusOf = (k) => (byKey[k] ??= meta(tj('issue', 'get', k))).status;
  forward(runs); listen(runs);

  // A closed issue gives its worktree and session back.
  for (const key of Object.keys(runs)) {
    const i = try_(() => (statusOf(key), byKey[key]));
    if (!i || !CLOSED.includes(i.status) || alive(runs[key])) continue;
    const r = runs[key], p = projects[i.project_id];
    const ahead = i.status === 'done' && r.landed ? Number(try_(() => run('git', ['-C', r.wt, 'rev-list', '--count', `${r.landed}..HEAD`]))) : 0;
    const late = lateWork(r.landed, ahead, p.base, i.properties?.branch?.trim());
    if (late) {
      comment(key, late); try_(() => relabel(key, 'remove', CFG.landLabel)); t('issue', 'update', key, '--status=active'); i.status = 'in_progress';
      delete r.landed; saveRuns(runs);
      log(null, 'land', key, 'reopened', 'commits after the hand-off');
    } else log(null, 'cleanup', key, ...forget(p, key, runs));
  }

  // Only parked requests are applied, so the normal todo gate reserves the expanded footprint.
  for (const i of issues.filter((x) => x.status === 'todo' && x.properties?.['footprint-request'] != null && !alive(runs[x.identifier]))) {
    const expansion = requestedFootprint(i, tj('comment', 'list', i.identifier, '--limit', '500'));
    const flags = ['--unset=footprint-request'];
    if (expansion) {
      flags.push(`--set=footprint=${expansion.footprint.join(',')}`);
      if (expansion.clearHumanHold) flags.push(`--remove-label=${CFG.humanLabel}`);
    } else comment(i.identifier, 'Bridge: the footprint request did not identify a worker comment with valid repo-relative paths. Submit a new request before editing them.');
    const updated = tj('issue', 'update', i.identifier, ...flags);
    Object.assign(i, { footprint: expansion?.footprint ?? i.footprint, properties: updated.properties, labels: updated.labels ?? [] });
    if (expansion) log(null, 'footprint expanded', i.identifier, expansion.footprint.join(','));
  }

  // Tell the human once per needs-human episode (state/notified.json, so restarts don't re-ping).
  for (const i of issues.filter(() => CFG.notify?.ntfy)) {
    const step = notifyStep(i);
    if (step === 'notify') {
      try_(() => run('curl', ['-fsS', '-m', '10', '-H', `Title: ${i.identifier} needs you`, '-d', i.title, CFG.notify.ntfy]));
      notified.push(i.identifier); log(null, 'notify', i.identifier);
    } else if (step === 'clear') notified.splice(notified.indexOf(i.identifier), 1);
    if (step) writeFileSync(NOTIFIED, JSON.stringify(notified));
  }

  const flying = (i) => ['in_progress', 'in_review'].includes(i.status);
  for (const i of issues.filter((x) => flying(x) && x.labels.includes(CFG.freshLabel))) {
    const step = freshStep(i, true, alive(runs[i.identifier]) ? 1 : 0);
    if (step === 'rerun') restartFresh(projects[i.project_id], i, runs); else log(`f${i.identifier}`, 'fresh', i.identifier, 'waits for the active run to end');
  }

  // In progress = an agent holds the issue: keep it running until it closes the issue, sets in_review (waits for a
  // review, not for an agent) or parks on a blocker or a human. Naming another agent in `agent` hands the issue on:
  // the next run is that agent's. A reviewed, handed-on or parked issue starts the count of fruitless runs afresh.
  // A run the usage limit cut off is not one of them: it does not count, and no agent or wave starts until the limit
  // resets (it is the account's: every other run would hit it too).
  for (const [key, r] of Object.entries(runs).filter(([, x]) => x.from != null && !alive(x))) {
    const output = finishRunOutput(key, r);
    if (r.provider === 'codex') r.session = codexThread(output, r.session);
    else if (r.provider === 'agy') r.session = agySession(output, r.session);
    const until = limitedUntil(output, Date.now(), !process.env.AGENT_TZ || process.env.AGENT_TZ === process.env.TZ);
    if (until) { limit = Math.max(limit, until); log(null, 'limit', key, 'run not counted, agents wait until', new Date(limit).toISOString().slice(11, 16), 'UTC'); }
    const records = r.checkFile && try_(() => readCheckRecords(r.checkFile));
    observeTime(key, r, byKey[key] && inLand(byKey[key]) ? 'land' : 'idle');
    runs[key] = finishedRun(key, r, records || '', Date.now(), !!until);
    saveRuns(runs);
    if (r.checkFile) try_(() => rmSync(r.checkFile, { force: true }));
    if (r.checkFile) try_(() => rmSync(`${r.checkFile}.timing`, { force: true }));
  }
  const limited = Date.now() < limit;
  const roomLeft = () => slots(issues, CFG.maxWave, runs);
  for (const [key, r] of Object.entries(runs)) {
    const i = byKey[key];
    const waiting = i && inLand(i) ? 'land' : 'idle';
    if (r.from == null && r.timing && r.timing.phase !== waiting) {
      observeTime(key, r, waiting);
      saveRuns(runs);
    }
    if (i?.status === 'in_review' && r.n) { r.n = 0; saveRuns(runs); }
    if (!r.retry) continue;
    if (!keepRetry(i, r, profiles, statusOf)) {
      delete r.retry; saveRuns(runs);
    } else log(`retry-${key}`, 'check', key, 'waiting for test slots, retry after', new Date(r.retry.at).toISOString());
  }
  for (const i of issues.filter((x) => x.status === 'in_progress')) {
    const r = runs[i.identifier], { name, agent: a } = issueAgent(i, r, profiles);
    const why = whyNot(i, [], statusOf) ?? (a ? null : `no agent "${name}"`);
    const retry = r?.retry && { at: r.retry.at, now: Date.now(), room: roomLeft() };
    const step = runStep(alive(r), why, sameAssignment(r, a, i) ? r.n : 0, CFG.maxRuns, retry);
    if (step === 'park') {
      if (!a) { comment(i.identifier, `Bridge: this issue names the agent "${name}", which does not exist. Agents: ${agents.map((x) => x.name).join(', ')}.`); relabel(i.identifier, 'add', CFG.humanLabel); }
      t('issue', 'update', i.identifier, '--status=todo'); i.status = 'todo';
      if (r) { r.n = 0; saveRuns(runs); }
      log(null, 'park', i.identifier, why);
    } else if (step && name === 'advisor') {
      const id = advisorRequest(i), { request, answer } = consultation(i, r, tj('comment', 'list', i.identifier, '--limit', '500'));
      if (answer || !request || step === 'stuck') {
        if (!answer) comment(i.identifier, `Bridge: advisor request ${id} ${request ? `ended after ${r.n} runs without an answer` : 'does not name a worker comment on this issue'}. Returning to ${holder(i, r)}.`);
        t('issue', 'update', i.identifier, '--unset=advisor-request'); delete i.properties['advisor-request'];
        log(null, 'advisor', i.identifier, `request ${id}`, answer ? `answered in comment ${answer.id}` : 'returned without an answer');
      } else if (!limited) start(projects[i.project_id], i, runs, a, agents, request);
    } else if (step === 'stuck') {
      comment(i.identifier, `Bridge: ${r.n} runs of ${name} in a row ended without closing the issue, a hand-off, a blocker or a question. Log: ${DIR}/logs/${i.identifier}.log`);
      relabel(i.identifier, 'add', CFG.humanLabel); i.labels.push(CFG.humanLabel);
      log(null, 'stuck', i.identifier, `after ${r.n} runs`);
    } else if (step === 'start' && !limited) start(projects[i.project_id], i, runs, a, agents);
  }

  // Wave: whenever fewer than cfg.maxWave issues are in work, the orchestrator fills the free slots from the startable
  // issues. cfg.maxWave caps new candidates. Eligible resumptions always come first.
  // Overlap projects can fill unused places with conflicting footprints. A needs-human issue is human-owned (spec approval, QA): no footprint call,
  // never offered.
  const held = issues.filter(flying);
  const free = issues.filter((x) => x.status === 'todo' && !whyNot(x, [], statusOf));
  // The land queue and milestone run detached. Include issues reopened during cleanup, even if they were closed at listing time.
  const landing = lands(projects, issues, byKey, statusOf, runs);
  const queueEmpty = milestoneQueueEmpty(Object.values(byKey), projects);
  milestones(projects, (p) => queueEmpty &&
    !landing.has(p.key) && !landable(issues.filter((x) => projects[x.project_id] === p), Infinity, statusOf).length, statusOf);
  const room = roomLeft();
  if (room <= 0 || limited) return;
  // Asked about every issue once: what an earlier wave did not start stays out until the issues change or a person
  // comments on it, so the next wave gets the ones behind it at once.
  const same = snapshot(issues) === last.snap, busy = () => roomLeft() < CFG.maxWave;
  let refused = stillRefused(last.refused, same, (k) => JSON.stringify(byKey[k].said ??= said(tj('comment', 'list', k))));
  const ready = waveFootprints(i => estimateFootprint(projects[i.project_id], i, o), (i, value) => {
    t('issue', 'update', i.identifier, `--set=footprint=${value}`);
    log(null, 'footprint', i.identifier, value);
  }, (i, why) => log(null, 'footprint', i.identifier, 'failed', why));
  const offering = () => {
    const waiting = offer(free.filter(x => x.status === 'todo' && !(x.identifier in refused)),
      (x, taken) => ready(x) && !whyNot(x, [...held, ...taken], statusOf, projects[x.project_id].sharedPaths, projects[x.project_id].overlap),
      x => runs[x.identifier], CFG.maxWave, (x, taken) => !projects[x.project_id].overlap ||
        !clashes(x, [...held, ...taken], projects[x.project_id].sharedPaths).length);
    for (const x of waiting) {
      x.said ??= said(tj('comment', 'list', x.identifier));
      if (projects[x.project_id].overlap) x.shares = clashes(x, [...held, ...waiting], projects[x.project_id].sharedPaths);
    }
    return waiting;
  };
  let waiting = offering();
  if (!waiting.length && Object.keys(refused).length && again(last.empties, (Date.now() - last.at) / 1000)) refused = {}, waiting = offering();
  if (!waiting.length) return;
  if (!o) throw new Error(`no orchestrator agent "${CFG.orchestrator ?? 'orchestrator'}" in agents/`);
  const out = orchestrate(projects, issues, waiting, agents, o, runs, statusOf, room), wave = picks(out, waiting.map((i) => i.identifier), agents.map((a) => a.name));
  for (const { key, agent: pickedAgent } of wave) {
    const i = byKey[key], p = projects[i.project_id], why = roomLeft() <= 0 ? 'no free slot' : whyNot(i, held, statusOf, p.sharedPaths, p.overlap);
    if (why) { log(null, 'wait', key, why); continue; }
    if (freshStep(i, false, 0) === 'on-assign') restartFresh(p, i, runs);
    const consult = consulting(i, runs[key]), agent = consult ? holder(i, runs[key]) : pickedAgent;
    t('issue', 'update', key, '--status=active', `--set=agent=${agent}`); i.status = 'in_progress'; i.agent = agent;
    log(null, 'assign', key, p.repo, '->', agent, `footprint=${i.footprint.join(',')}`);
    if (!consult) start(p, i, runs, agents.find((a) => a.name === agent), agents);
    held.push(i);
  }
  log(null, 'wave', wave.length ? wave.map((w) => w.key).join(',') : `nothing to start (${reason(out)})`, `of ${waiting.map((i) => i.identifier)}`);
  const picked = wave.map((w) => w.key);
  for (const f of fixes(out, waiting.map((i) => i.identifier).filter((k) => !picked.includes(k)), issues)) {
    const done = try_(() => {
      if (f.duplicate && CLOSED.includes(tj('issue', 'get', f.duplicate).status)) return false;
      if (f.after) t('issue', 'link', f.after, f.key); else relabel(f.key, 'add', CFG.humanLabel);
      const outcome = f.after ? `waits for ${f.after}` : f.duplicate ? `for a person, possible duplicate of ${f.duplicate}` : 'for a person';
      comment(f.key, `Bridge: ${outcome} (the orchestrator: ${f.why})`);
      return true;
    });
    log(null, 'fix', f.key, f.after ? `after ${f.after}` : CFG.humanLabel, done ? f.why : 'failed');
  }
  // The snapshot the next tick will see (its own starts are no change; the fixes are). A round ends when nothing is
  // left to offer; while something runs it is not retried: the next free slot asks again.
  refused = refuse(refused, waiting, picked);
  const over = !wave.length && !busy() && !offering().length;
  last = { snap: snapshot(issues), refused, empties: wave.length || busy() ? 0 : (same ? last.empties : 0) + (over ? 1 : 0), at: Date.now() };
}

// Agents call the tracker as plain `lific …`: a wrapper on their PATH (lificWrapper) pins the HTTP backend and marks their comments.
// It is lific.cjs with `lific` a symlink to it: Node takes the module type from the real path, so require works there.
const HOOKS = inboxSettings(`${DIR}/bin/baton-inbox.cjs`);
function agentBin() {
  mkdirSync(`${DIR}/bin`, { recursive: true });
  writeFileSync(`${DIR}/bin/lific.cjs`, lificWrapper(process.execPath, CFG.lific.bin)); chmodSync(`${DIR}/bin/lific.cjs`, 0o755);
  rmSync(`${DIR}/bin/lific`, { force: true }); symlinkSync('lific.cjs', `${DIR}/bin/lific`);
  const memoryConfig = shellArg(JSON.stringify(CFG.memory ?? {}));
  writeFileSync(`${DIR}/bin/baton-check`, `#!/bin/sh\nBATON_MEMORY_CONFIG=${memoryConfig} exec ${shellArg(process.execPath)} ${shellArg(`${ROOT}/scripts/check-log.mjs`)} "$@"\n`, { mode: 0o755 });
  writeFileSync(`${DIR}/bin/baton-context`, `#!/bin/sh\nexec ${shellArg(process.execPath)} ${shellArg(`${ROOT}/scripts/worker-context.mjs`)} "$@"\n`, { mode: 0o755 });
  writeFileSync(`${DIR}/bin/baton-inbox.cjs`, inboxHook(process.execPath)); chmodSync(`${DIR}/bin/baton-inbox.cjs`, 0o755);
  // Open /hooks under the same session flags as a worker so Codex can remember trust for just these handlers.
  writeFileSync(`${DIR}/bin/review-codex-hooks`, `#!/bin/sh\nexec codex ${HOOKS.codex.map(shellArg).join(' ')} "$@"\n`, { mode: 0o755 });
  mkdirSync(`${DIR}/agy-inbox`, { recursive: true });
  writeFileSync(`${DIR}/agy-inbox/plugin.json`, JSON.stringify({ name: 'baton-inbox', displayName: 'Baton Inbox', version: '1.0.0',
    description: 'Delivers live baton issue comments to running agy workers.' }, null, 2));
  writeFileSync(`${DIR}/agy-inbox/hooks.json`, HOOKS.agy);
  writeFileSync(`${DIR}/bin/install-agy-hooks`, `#!/bin/sh\nexec agy plugin install ${shellArg(`${DIR}/agy-inbox`)} "$@"\n`, { mode: 0o755 });
}
const loop = async () => {
  for (; ; await new Promise((r) => setTimeout(r, CFG.tickSec * 1000))) {
    try { tick(); } catch (e) { log('err', 'tick error', e.message.split('\n')[0]); }
  }
};
if (process.argv[1] === fileURLToPath(import.meta.url)) mkdirSync(DIR, { recursive: true }), agentBin(), process.argv.includes('--once') ? tick() : loop();
