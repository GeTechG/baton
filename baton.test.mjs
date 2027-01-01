// node --test baton.test.mjs — baton's pure scheduling logic (no tracker, no GitHub).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { list, overlaps, meta, whyNot, clashes, landDefer, notifyStep, repoMap, freshStep, runStep, limitedUntil, agentEnv, agentPath, tail, holder, snapshot, refuse, stillRefused, again, fixes, offer, slots, offered, said, team, picks, reason, oneShot, profile, sameAgent, runCommand, codexThread, codexOneShot, agySession, agyOneShot, byBoard, footprintPolicy, requestedFootprint, firstPrompt, setup, reap, milestoneQueueEmpty, milestoneDue, landedWork, redStages, culprit, excerpt, fixIssue, landable, lateWork, landDue, probe, landStages, landCmd, bounced, news, inboxSettings, inboxHook, runMark, marked, lificWrapper, unseen, ownBranch, addTree } from './baton.mjs';
import { landStatus } from './land-status.mjs';
import { estimatedPaths, footprintPrompt, waveFootprints } from './baton.mjs';
import { finishedRun, keepRetry, landMergePreflight, landQueue, landRefresh, landBaseChanged, staleGateAction, redBranch } from './baton.mjs';
import { guidance, projectGuidance } from './scripts/project-guidance.mjs';
import { withGuidance, advisorRequest, agentProfiles, consulting, consultation, issueAgent, providerFor, runPrompt, runSession } from './baton.mjs';
import { codexUsage, jsonLines, usageSummary, weeklyQuota } from './usage.mjs';
import { checkPreview, memoryStep, parseMeminfo, readCheckRecords, slotTimeout } from './scripts/check-log.mjs';
import { checkpointText } from './scripts/worker-context.mjs';

const issue = (key, props = {}, labels = [], project_id = 'app') => meta({ identifier: key, project_id, labels, status: 'todo',
  properties: { ...(props.fp == null ? {} : { footprint: props.fp }), ...(props.agent ? { agent: props.agent } : {}) }, blocked_by: props.bb });

test('footprint parsing: backticks, trailing punctuation, bullets, prose', () => {
  assert.deepEqual(list('`src/a.js`, `test/greet.test.js`'), ['src/a.js', 'test/greet.test.js']); // round-1 Haiku bug
  assert.deepEqual(list('src/b.js, test/farewell.test.js.'), ['src/b.js', 'test/farewell.test.js']);
  assert.deepEqual(list('Files this task edits:\n- **src/c.js**\n- test/area.test.js;'), ['src/c.js', 'test/area.test.js']);
  assert.deepEqual(list(undefined), []);
});

test('footprint: reject empty estimates without changing how stored empty footprints are compared', () => {
  for (const out of ['', '  \n', ', ,', 'No paths to list.']) assert.throws(() => estimatedPaths(out), /empty estimate/);
  assert.deepEqual(estimatedPaths('`specs/audio.md`, src/audio.js.'), ['specs/audio.md', 'src/audio.js']);
  assert.equal(overlaps(issue('OS-1', { fp: '' }).footprint, ['src/']), true);
});

test('footprint: ask for actual shared paths when the hint would leave an empty estimate', () => {
  const p = { sharedPaths: ['specs/', 'docs/log.md'], footprintHint: 'Omit specs/.' };
  const task = { title: 'Update spec', description: 'Edit specs/audio.md' };
  const prompt = footprintPrompt(p, task, 'specs/');
  assert.match(prompt, /Edit specs\/audio.md/);
  assert.match(prompt, /Omit specs\/\.[\s\S]*only edits shared paths \(specs\/, docs\/log.md\).*list those paths/);
  assert.doesNotMatch(footprintPrompt({}, task, 'specs/'), /shared paths/);
});

test('wave: an empty or failed footprint skips only that issue, once per tick, even for parked work', () => {
  const todo = [issue('OS-1', { fp: 'src/a' }), issue('OS-2'), issue('OS-3'), issue('OS-4'), issue('OS-5'), issue('OS-6')];
  const attempts = [], writes = [], failures = [];
  const ready = waveFootprints(i => {
    attempts.push(i.identifier);
    if (i === todo[1]) return '';
    if (i === todo[2]) throw new Error('tree unavailable\nmore output');
    return '`specs/audio.md`';
  }, (i, value) => {
    writes.push([i.identifier, value]);
    if (i === todo[3]) throw new Error('write failed');
  }, (i, reason) => failures.push([i.identifier, reason]));
  const waiting = () => offer(todo, ready, i => i === todo[2], 2);
  assert.deepEqual(waiting(), [todo[0], todo[4]]);
  assert.deepEqual(waiting(), [todo[0], todo[4]]);
  assert.deepEqual(attempts, ['OS-2', 'OS-3', 'OS-4', 'OS-5']);
  assert.deepEqual(writes, [['OS-4', 'specs/audio.md'], ['OS-5', 'specs/audio.md']]);
  assert.deepEqual(failures, [['OS-2', 'empty estimate'], ['OS-3', 'tree unavailable'], ['OS-4', 'write failed']]);
  assert.deepEqual(todo.map(i => i.footprint), [['src/a'], null, null, null, ['specs/audio.md'], null]);
  const retry = waveFootprints(() => 'src/b', () => {}, assert.fail);
  assert.deepEqual(offer(todo, retry, () => false, 2), todo.slice(0, 2));
  assert.deepEqual(todo[1].footprint, ['src/b']);
});

test('tracker issue -> scheduler terms: footprint and agent properties, native blockers, active = in_progress', () => {
  assert.equal(issue('OS-2', { agent: ' reviewer ' }).agent, 'reviewer');
  assert.equal(issue('OS-2').agent, null);
  assert.deepEqual(issue('OS-2', { bb: ['OS-12', 'LIB-3'] }).blockedBy, ['OS-12', 'LIB-3']);
  assert.deepEqual(issue('OS-2').blockedBy, []);
  assert.equal(issue('OS-2').footprint, null); // no footprint property => baton estimates it
  assert.deepEqual(issue('OS-2', { fp: '`src/a.js`, test/a.test.js.' }).footprint, ['src/a.js', 'test/a.test.js']);
  assert.equal(meta({ identifier: 'K-1', status: 'active', labels: [] }).status, 'in_progress');
  assert.equal(meta({ identifier: 'K-1', status: 'in_review' }).status, 'in_review');
  assert.equal(meta({ identifier: 'K-1', status: 'todo' }, ['K-1']).notified, true);
});

test('run decision: leave a live agent alone, park a waiting issue, restart a quiet one, give up after max runs', () => {
  assert.equal(runStep(true, 'needs-human', 9, 3), null);
  assert.equal(runStep(false, 'blocked by LIB-3', 1, 3), 'park');
  assert.equal(runStep(false, null, 0, 3), 'start');
  assert.equal(runStep(false, null, 2, 3), 'start');
  assert.equal(runStep(false, null, 3, 3), 'stuck');
});

test('usage limit: a run it cut off says when it resets; a run that only came close, or failed otherwise, does not', () => {
  const j = (...es) => es.map((e) => JSON.stringify(e)).join('\n') + '\n', now = 1_000_000;
  const rl = (status, resetsAt) => ({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt, rateLimitType: 'five_hour' } });
  const hit = { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, api_error: 'usage_limit_reached' };
  assert.equal(limitedUntil(j(rl('rejected', 1793298000), { type: 'assistant' }, hit), now), 1793298000000);
  assert.equal(limitedUntil(j(rl('allowed_warning', 1793290000), rl('rejected', 1793298000), hit), now), 1793298000000);
  assert.equal(limitedUntil(j(hit), now), now + 15 * 60_000); // no reset in the log
  assert.equal(limitedUntil(j(rl('allowed_warning', 1793298000), { type: 'result', subtype: 'success' }), now), null);
  assert.equal(limitedUntil(j({ type: 'result', is_error: true, api_error: 'overloaded' }), now), null);
  assert.equal(limitedUntil('{"type":"result","api_error":"usage_li', now), null); // a line still being written
  assert.equal(limitedUntil('', now), null);
});

test('Codex quota waits for the reported local reset or falls back to 15 minutes', () => {
  const now = new Date(2026, 10, 20, 9, 0).getTime(), later = now + 15 * 60_000;
  const hit = (suffix) => JSON.stringify({ type: 'turn.failed', error: { message: `You’ve hit your usage limit. ${suffix}` } });
  assert.equal(limitedUntil(hit('Try again at 12:02 PM.'), now), new Date(2026, 10, 20, 12, 2).getTime());
  assert.equal(limitedUntil(hit('Try again at Nov 21st, 2026 12:02 AM.'), now), new Date(2026, 10, 21, 0, 2).getTime());
  assert.equal(limitedUntil(hit('Try again later.'), now), later);
  assert.equal(limitedUntil(JSON.stringify({ type: 'turn.failed', error: { message: 'Your workspace is out of credits. Add credits to continue.' } }), now), later);
  assert.equal(limitedUntil(hit('Try again at 1:11 AM.'), now), later);
  assert.equal(limitedUntil(hit('Try again at 11:00 AM.'), now, false), later);
});

test('agy quota waits for an ISO or relative reset or falls back to 15 minutes', () => {
  const now = Date.parse('2026-12-10T14:00:00Z'), later = now + 15 * 60_000;
  const hit = (error) => JSON.stringify({ event: 'result', result: { status: 'ERROR', error } });
  assert.equal(limitedUntil(hit('RESOURCE_EXHAUSTED: quota exceeded, resets at 2026-12-10T17:03:30Z'), now), Date.parse('2026-12-10T17:03:30Z'));
  assert.equal(limitedUntil(hit('Quota exhausted. Resets in 2h 11m 5s.'), now), now + ((2 * 60 + 11) * 60 + 5) * 1000);
  assert.equal(limitedUntil(hit('Usage limit reached, retry in 1d 2h'), now), now + (26 * 60) * 60_000);
  assert.equal(limitedUntil(hit('Rate limit exceeded; resets at 2026-12-10T13:00:00Z'), now), later);
  assert.equal(limitedUntil(hit('Out of credits'), now), later);
  assert.equal(limitedUntil(hit('invalid model selection'), now), null);
  assert.equal(limitedUntil(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'quota exceeded' } }), now), null);
});

test('provider selection keeps legacy profiles, picks the matching model and allows a per-agent override', () => {
  assert.deepEqual(profile({ model: 'opus' }), { provider: 'claude', model: 'opus' });
  assert.deepEqual(profile({ model: { claude: 'opus' } }, 'codex'), { provider: 'codex', model: undefined });
  assert.equal(profile({ provider: 'codex', model: { codex: 'example' } }, 'claude').model, 'example');
  assert.equal(profile({ provider: 'agy', model: { agy: 'gemini-4-neon-high' } }, 'claude').model, 'gemini-4-neon-high');
  assert.deepEqual(profile({ model: { claude: 'opus', agy: 'gemini-4-carbon-medium' } }, 'agy'), { provider: 'agy', model: 'gemini-4-carbon-medium' });
  assert.ok(sameAgent({ agent: 'worker' }, { name: 'worker', provider: 'claude' }));
  assert.ok(!sameAgent({ agent: 'worker' }, { name: 'worker', provider: 'codex' }));
  assert.ok(!sameAgent({ agent: 'worker' }, { name: 'worker', provider: 'agy' }));
  assert.ok(sameAgent({ agent: 'worker', provider: 'agy' }, { name: 'worker', provider: 'agy' }));
  assert.ok(!sameAgent({ agent: 'old', provider: 'codex' }, { name: 'worker', provider: 'codex' }));
  assert.throws(() => profile({}, 'other'), /unknown agent provider/);
});

test('provider map splits orchestrator, advisor and worker roles, with optional per-variant and default fallbacks', async () => {
  const { readFileSync } = await import('node:fs');
  const worker = JSON.parse(readFileSync('agents/worker.json', 'utf8'));
  const advisor = JSON.parse(readFileSync('agents/advisor.json', 'utf8'));
  const orchestrator = JSON.parse(readFileSync('agents/orchestrator.json', 'utf8'));

  const split = { orchestrator: 'agy', advisor: 'claude', worker: 'codex' };
  assert.equal(providerFor(undefined, 'worker'), 'claude');
  assert.equal(providerFor('codex', 'advisor'), 'codex');
  assert.equal(providerFor(split, 'orchestrator'), 'agy');
  assert.equal(providerFor(split, 'boss', 'boss'), 'agy');
  assert.equal(providerFor(split, 'advisor'), 'claude');
  assert.equal(providerFor(split, 'worker'), 'codex');
  assert.equal(providerFor(split, 'worker-focused'), 'codex');
  assert.equal(providerFor(split, 'reviewer'), 'codex');
  assert.equal(providerFor({ advisor: 'agy', default: 'codex' }, 'orchestrator'), 'codex');
  assert.equal(providerFor({ advisor: 'agy', default: 'codex' }, 'worker'), 'codex');
  assert.equal(providerFor({ advisor: 'agy', default: 'codex' }, 'advisor'), 'agy');
  assert.equal(providerFor({ advisor: 'agy' }, 'orchestrator'), 'claude');
  assert.equal(providerFor({ advisor: 'agy' }, 'worker'), 'claude');
  assert.throws(() => providerFor({ worker: 'other' }, 'worker'), /unknown agent provider/);
  assert.throws(() => providerFor(['codex'], 'worker'), /unknown agent provider/);
  assert.throws(() => agentProfiles([worker], { advisor: 'other' }), /unknown agent provider/);

  const resolved = team(agentProfiles([worker, advisor, orchestrator], split));
  assert.deepEqual([resolved.o.provider, resolved.o.model], ['agy', orchestrator.model.agy]);
  assert.deepEqual([resolved.advisor.provider, resolved.advisor.model], ['claude', advisor.model.claude]);
  assert.deepEqual(resolved.agents.map((a) => [a.name, a.provider, a.model]), [
    ['worker', 'codex', worker.model.codex],
    ['worker-focused', 'codex', worker.variants[0].model.codex],
    ['worker-heavy', 'codex', worker.variants[1].model.codex],
  ]);

  const tiered = team(agentProfiles([worker, advisor, orchestrator], { ...split, 'worker-heavy': 'agy' }));
  assert.deepEqual(tiered.agents.map((a) => [a.name, a.provider, a.model]), [
    ['worker', 'codex', worker.model.codex],
    ['worker-focused', 'codex', worker.variants[0].model.codex],
    ['worker-heavy', 'agy', worker.variants[1].model.agy],
  ]);

  // A variant without its own model map still resolves the model for its overridden provider from the parent map.
  const inheritedModel = { ...worker, variants: [{ name: 'worker-heavy', description: 'Heavy' }] };
  assert.deepEqual(agentProfiles([inheritedModel], { worker: 'codex', 'worker-heavy': 'agy' }).find((a) => a.name === 'worker-heavy').model,
    worker.model.agy);

  // Explicit provider in a local profile or variant overrides config.json; custom orchestrator name inherits `orchestrator`.
  const localAdvisor = { ...advisor, provider: 'agy' };
  const customOrch = { ...orchestrator, name: 'boss' };
  const localWorker = { ...worker, provider: 'claude', variants: [{ ...worker.variants[1], provider: 'codex' }] };
  const overridden = team(agentProfiles([localWorker, localAdvisor, customOrch], { orchestrator: 'agy', advisor: 'codex', worker: 'agy', 'worker-heavy': 'agy' }, 'boss'), 'boss');
  assert.equal(overridden.o.provider, 'agy');
  assert.equal(overridden.advisor.provider, 'agy');
  assert.equal(overridden.agents.find((a) => a.name === 'worker').provider, 'claude');
  assert.equal(overridden.agents.find((a) => a.name === 'worker-heavy').provider, 'codex');

  // A standalone local variant file without its own provider inherits `worker` unless named explicitly.
  const standaloneHeavy = { name: 'worker-heavy', model: { codex: 'sol', agy: 'neon' }, instructions: 'Heavy' };
  assert.equal(agentProfiles([worker, standaloneHeavy], split).find((a) => a.name === 'worker-heavy').provider, 'codex');
  assert.equal(agentProfiles([worker, standaloneHeavy], { ...split, 'worker-heavy': 'agy' }).find((a) => a.name === 'worker-heavy').provider, 'agy');
});

const hooks = inboxSettings("/tmp/a worker's hooks/inbox.cjs");

test('worker commands isolate provider flags and resume the specific thread', () => {
  const a = { provider: 'codex', model: 'example' }, prompt = '-task with spaces';
  assert.deepEqual(runCommand(a, null, true, hooks, prompt),
    ['codex', 'exec', '--approve-for-me', '--trust', '--json', ...hooks.codex, '--model', 'example', '--', prompt]);
  assert.deepEqual(runCommand({ provider: 'codex' }, 'thread', false, hooks, prompt, { codexCmd: ['custom', 'exec'] }),
    ['custom', 'exec', '--trust', '--json', ...hooks.codex, 'resume', 'thread', '--', prompt]);
  const claude = { provider: 'claude', model: 'opus' }, cfg = { cmd: ['wrapper'] };
  assert.deepEqual(runCommand(claude, 'uuid', true, hooks, prompt, cfg), ['wrapper', '--model', 'opus', '--session-id', 'uuid', '--settings', hooks.claude, prompt]);
  assert.ok(runCommand(claude, 'uuid', false, hooks, prompt, cfg).includes('--resume'));
  assert.ok(codexOneShot('example').includes('--ephemeral'));
  assert.ok(!codexOneShot('example').includes('--trust'));
  assert.deepEqual(codexOneShot('example').slice(-3), ['--model', 'example', '-']);
  assert.ok(!codexOneShot().includes('--model'));
});

test('each worker CLI gets the issue checkpoint directory on both a new run and a resume', () => {
  const dir = '/tmp/local context/issue-OS-1';
  for (const provider of ['codex', 'claude', 'agy']) for (const first of [true, false]) {
    const argv = runCommand({ name: 'worker', provider }, 'saved-session', first, hooks, 'prompt', {}, dir);
    const flag = argv.indexOf('--add-dir');
    assert.ok(flag > 0);
    assert.equal(argv[flag + 1], dir);
    if (!first) assert.ok(flag < argv.indexOf('saved-session'));
  }
});

test('checkpoint formatting bounds the note in UTF-8 bytes', () => {
  assert.equal(checkpointText('  Found path-to-renderer.\n\n'), 'Found path-to-renderer.\n');
  assert.throws(() => checkpointText('  \n'), /Write a checkpoint/);
  assert.equal(Buffer.byteLength(checkpointText('a'.repeat(5999))), 6000);
  assert.throws(() => checkpointText('я'.repeat(3000)), /6000 bytes/);
});

test('baton-context preserves an issue checkpoint across processes and rejects oversized updates', async (t) => {
  const { mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'), { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(`${tmpdir()}/baton context `), file = `${dir}/checkpoint.md`;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const context = (action, input, path = file) => spawnSync(process.execPath, ['scripts/worker-context.mjs', action], {
    input, encoding: 'utf8', env: { ...process.env, BATON_CONTEXT_FILE: path },
  });
  assert.equal(context('show').stdout, '');
  const saved = context('save', 'Checked parser.check.\nNext: run the focused fixture.');
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(context('show').stdout, 'Checked parser.check.\nNext: run the focused fixture.\n');
  assert.equal(context('show', undefined, `${dir}/other.md`).stdout, '');
  assert.equal(context('save', 'x'.repeat(7000)).status, 1);
  assert.match(context('show').stdout, /^Checked parser.check/);
  assert.equal(context('save', 'Next: recheck the schema.').status, 0);
  assert.deepEqual(readdirSync(dir), ['checkpoint.md']);
  assert.equal(context('show').stdout, 'Next: recheck the schema.\n');
  writeFileSync(`${dir}/unrelated`, 'unrelated data');
  symlinkSync('unrelated', `${dir}/link.md`);
  const symlink = context('show', undefined, `${dir}/link.md`);
  assert.equal(symlink.status, 1);
  assert.equal(symlink.stdout, '');
});

test('Codex worker trust respects explicit flags in a custom command prefix', () => {
  const a = { provider: 'codex' };
  const args = (flag) => runCommand(a, null, true, hooks, 'prompt', { codexCmd: ['codex', 'exec', flag] });
  assert.equal(args('--trust').filter((arg) => arg === '--trust').length, 1);
  assert.ok(!args('--ignore-user-config').includes('--trust'));
});

test('Codex effort follows the worker on resume and the orchestrator on scheduling calls', () => {
  const a = { provider: 'codex', codexEffort: 'high' };
  for (const [args, effort] of [
    [runCommand(a, 'thread', true, hooks, 'prompt'), 'high'],
    [runCommand(a, 'thread', false, hooks, 'prompt'), 'high'],
    [codexOneShot('example', 'medium'), 'medium'],
    [codexOneShot('example'), undefined],
    [runCommand({ ...a, codexEffort: undefined }, 'thread', true, hooks, 'prompt'), undefined],
    [runCommand({ ...a, provider: 'claude' }, 'thread', true, hooks, 'prompt'), undefined],
  ]) {
    assert.deepEqual(args.flatMap((arg, index) => arg === '--effort' ? [args[index + 1]] : []), effort ? [effort] : []);
    assert.ok(!args.some((arg) => arg.startsWith('model_reasoning_effort=')));
  }
});

test('Codex worker variants set Standard speed, bounded context and matching subagent settings', async () => {
  const { readFileSync } = await import('node:fs');
  const worker = JSON.parse(readFileSync('agents/worker.json', 'utf8'));
  const advisor = JSON.parse(readFileSync('agents/advisor.json', 'utf8'));
  const profiles = team(agentProfiles([worker, advisor], 'codex'));
  assert.deepEqual(profiles.agents.map((a) => [a.name, a.model, a.codexEffort]), [
    ['worker', 'gpt-6.1-terra', 'medium'], ['worker-focused', 'gpt-6.1-terra', 'high'], ['worker-heavy', 'gpt-6.2-sol', 'medium'],
  ]);
  const thresholds = { worker: 160000, 'worker-focused': 200000, 'worker-heavy': 240000 };
  for (const a of profiles.agents) for (const first of [true, false]) {
    assert.equal(a.instructions, worker.instructions);
    const argv = runCommand(a, 'thread', first, hooks, 'prompt');
    assert.equal(argv[argv.indexOf('--model') + 1], a.model);
    assert.ok(argv.includes('service_tier="default"'));
    assert.ok(argv.includes(`agents.default_subagent_model="${a.model}"`));
    assert.ok(argv.includes(`agents.default_subagent_reasoning_effort="${a.codexEffort}"`));
    assert.ok(argv.includes('tool_output_token_limit=4000'));
    assert.ok(argv.includes(`model_auto_compact_token_limit=${thresholds[a.name]}`));
  }
  assert.ok(runCommand(profiles.advisor, null, true, hooks, 'prompt').includes('service_tier="default"'));
  assert.ok(codexOneShot().includes('service_tier="default"'));
  assert.ok(runCommand({ name: 'worker', provider: 'codex', codexCompactTokens: 80000 }, null, true, hooks, 'prompt').includes('model_auto_compact_token_limit=80000'));
  assert.ok(runCommand({ name: 'custom', provider: 'codex', compactTokens: 80000 }, null, true, hooks, 'prompt').includes('model_auto_compact_token_limit=80000'));
  const local = { name: 'worker-heavy', model: 'local-sol', instructions: 'Local override' };
  assert.equal(agentProfiles([worker, local], 'codex').find((a) => a.name === 'worker-heavy').model, 'local-sol');
  const mixed = { ...worker, variants: [{ ...worker.variants.find((a) => a.name === 'worker-heavy'), provider: 'agy', model: { agy: 'gemini-4-neon-high' } }] };
  const heavy = agentProfiles([mixed], 'codex').find((a) => a.name === 'worker-heavy');
  assert.deepEqual([heavy.provider, heavy.model, heavy.instructions], ['agy', 'gemini-4-neon-high', worker.instructions]);
  assert.ok(!runCommand(heavy, null, true, hooks, 'prompt').some((arg) => arg.startsWith('agents.default_subagent_model=')));
});

test('Claude and Antigravity resolve all worker tiers with their own CLI options', async () => {
  const { readFileSync } = await import('node:fs');
  const worker = JSON.parse(readFileSync('agents/worker.json', 'utf8'));
  const advisor = JSON.parse(readFileSync('agents/advisor.json', 'utf8'));
  const claude = team(agentProfiles([worker, advisor], 'claude'));
  assert.deepEqual(claude.agents.map((a) => [a.name, a.model, a.claudeEffort]), [
    ['worker', 'claude-sonnet-5-5', 'medium'], ['worker-focused', 'claude-sonnet-5-5', 'high'], ['worker-heavy', 'claude-opus-5-5', 'medium'],
  ]);
  assert.ok(runCommand(claude.advisor, null, true, hooks, 'prompt').includes('--effort'));
  for (const a of claude.agents) for (const first of [true, false]) {
    const argv = runCommand(a, 'session', first, hooks, 'prompt');
    assert.equal(argv[argv.indexOf('--effort') + 1], a.claudeEffort);
    assert.equal(argv[argv.indexOf('--autocompact') + 1], '200000');
    assert.equal(argv[argv.indexOf(first ? '--session-id' : '--resume') + 1], 'session');
    assert.ok(!argv.some((arg) => arg.startsWith('tool_output_token_limit=')));
  }
  const agy = team(agentProfiles([worker, advisor], 'agy'));
  assert.deepEqual(agy.agents.map((a) => [a.name, a.model]), [
    ['worker', 'gemini-4-hydrogen-high'], ['worker-focused', 'gemini-4-neon-medium'], ['worker-heavy', 'gemini-4-neon-high'],
  ]);
  for (const a of agy.agents) for (const first of [true, false]) {
    const argv = runCommand(a, 'session', first, hooks, 'prompt');
    assert.equal(argv[argv.indexOf('--model') + 1], a.model);
    assert.equal(argv.includes('--conversation'), !first);
    assert.ok(!argv.includes('--effort') && !argv.includes('--autocompact'));
    assert.ok(!argv.some((arg) => arg.startsWith('model_auto_compact_token_limit=')));
  }
});

test('checks display a bounded, clean excerpt even for a huge line', () => {
  const output = Buffer.from('first\n'.repeat(50) + 'x'.repeat(6000) + '\r\n\x1b[31merror\x1b[0m\n');
  for (const [success, limit] of [[true, 1000], [false, 3000]]) {
    const preview = checkPreview(output, true, success);
    assert.ok(preview.length <= limit + '… earlier output in log\n'.length);
    assert.match(preview, /earlier output in log/);
    assert.match(preview, /\nerror$/);
    assert.doesNotMatch(preview, /\x1b|first/);
  }
  assert.equal(checkPreview(Buffer.from('one\r\ntwo\n'), false, true), 'one\ntwo');
  assert.equal(checkPreview(Buffer.from(''), false, false), '');
});

test('memory: read available RAM and free swap from Linux meminfo in KiB', () => {
  const ram = 'MemTotal:       32768000 kB\nMemFree:          120000 kB\nMemAvailable:    6500000 kB\n';
  const swap = 'SwapTotal:      12000000 kB\nSwapFree:        1000000 kB\n';
  assert.deepEqual(parseMeminfo(ram + swap), { ramKiB: 32768000, availableKiB: 6500000, swapKiB: 12000000, freeSwapKiB: 1000000 });
  assert.deepEqual(parseMeminfo(ram + 'SwapTotal: 0 kB\nSwapFree: 0 kB\n'),
    { ramKiB: 32768000, availableKiB: 6500000, swapKiB: 0, freeSwapKiB: 0 });
  assert.deepEqual(parseMeminfo(ram + swap.replace('1000000', '0')), { ramKiB: 32768000, availableKiB: 6500000, swapKiB: 12000000, freeSwapKiB: 0 });
  assert.equal(parseMeminfo(undefined), null);
  assert.equal(parseMeminfo(ram), null);
  assert.equal(parseMeminfo(ram + swap.replace('1000000', '13000000')), null);
});

test('memory: heavy checks wait for RAM and swap to recover', () => {
  const sample = (availableKiB, freeSwapKiB, swapKiB = 1000) => ({ ramKiB: 1000, availableKiB, swapKiB, freeSwapKiB });
  assert.deepEqual(memoryStep(sample(99, 1000)), { waiting: true, reason: 'low available RAM' });
  assert.equal(memoryStep(sample(100, 101)).waiting, false);
  assert.deepEqual(memoryStep(sample(199, 100)), { waiting: true, reason: 'low available RAM and high swap usage' });
  assert.equal(memoryStep(sample(200, 100), {}, true).waiting, false);
  assert.equal(memoryStep(sample(199, 101), {}, true).waiting, false);
  assert.equal(memoryStep(sample(150, 0, 0)).waiting, false);
  assert.equal(memoryStep(sample(99, 0, 0)).waiting, true);
  assert.equal(memoryStep(sample(120, 1000), { minRamPct: 15 }).waiting, true);
  assert.equal(memoryStep(sample(250, 150), { highSwapMinRamPct: 30, highSwapUsedPct: 85 }).waiting, true);
  assert.deepEqual(memoryStep(null), { waiting: false, reason: 'memory metrics unavailable' });
  assert.deepEqual(memoryStep(null, {}, true), { waiting: true, reason: 'memory metrics unavailable' });
});

test('baton-check preserves argv, exit status and both streams in a private log', async (t) => {
  const { mkdtempSync, readFileSync, rmSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'), { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(`${tmpdir()}/baton check `);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const check = (...args) => spawnSync(process.execPath, ['scripts/check-log.mjs', ...args], { env: { ...process.env, TMPDIR: dir }, encoding: 'utf8' });
  const noisy = check(process.execPath, '-e', 'console.log(process.argv[1]); console.log("noise\\n".repeat(5000)); console.error("FAIL: check"); process.exitCode = 7', 'literal $argument; value');
  assert.equal(noisy.status, 7);
  assert.equal(noisy.stderr, '');
  assert.match(noisy.stdout, /Exit status: 7[\s\S]*FAIL: check/);
  assert.ok(noisy.stdout.length < 600);
  const path = noisy.stdout.split('\n')[0].slice('Log: '.length);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, 'utf8'), 'literal $argument; value\n' + 'noise\n'.repeat(5000) + '\nFAIL: check\n');
  assert.notEqual(check(process.execPath, '-e', '').stdout.split('\n')[0], noisy.stdout.split('\n')[0]);
  assert.equal(check(process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")').status, 143);
  assert.equal(check('timeout', '0.1', process.execPath, '-e', 'setInterval(() => {}, 1000)').status, 124);
  assert.equal(check(`${dir}/missing-command`).status, 127);
});

test('a timeout must end in the initial slot queue, with no test output anywhere after admission', () => {
  const header = 'test slots: 1 slot for the whole run\n';
  const wait = 'waiting for test slots: 0/12 free, need 1 — busy\n';
  const queue = header + wait.repeat(200);
  assert.equal(slotTimeout(124, queue), true);
  assert.equal(slotTimeout(124, '▶ lint\n  ⊘ skipped — no changes\n' + queue), true);
  for (const status of [0, 1, 137]) assert.equal(slotTimeout(status, queue), false);
  for (const log of ['', wait, header, header + 'waiting for test slots', queue + '▶ tests\n', queue + 'FAIL: test\n',
    header + '▶ slow test\n' + wait.repeat(200), 'FAIL: assertion\n' + queue, '▶ tests\n' + queue])
    assert.equal(slotTimeout(124, log), false);
});

test('baton-check records a slot timeout only before the first stage, keeping parallel checks separate', async (t) => {
  const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'), { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(`${tmpdir()}/baton-check-`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, timeout: 5000, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(`${dir}/resolution`, 'staged');
  git('add', 'resolution');
  writeFileSync(`${dir}/resolution`, 'more edits');
  mkdirSync(`${dir}/tools`);
  const run = runMark('OS-1', 2), file = `${dir}/checks`;
  const check = (stage, action, expected) => {
    writeFileSync(`${dir}/tools/check`, `#!/bin/sh
echo 'test slots: per stage'
echo 'waiting for test slots: 0/10 free, need 1 (stage: example)'
${action}
`, { mode: 0o755 });
    const result = spawnSync(process.execPath, [`${process.cwd()}/scripts/check-log.mjs`, '--wait-memory', 'timeout', '0.2', 'tools/check', stage], {
      cwd: dir, timeout: 5000, encoding: 'utf8', env: { ...process.env, BATON_MEMORY_CONFIG: '{"minRamPct":0,"highSwapMinRamPct":0}',
        TMPDIR: dir, BATON_RUN: run, BATON_CHECK_FILE: file },
    });
    assert.equal(result.status, expected, result.stderr);
    return result.stdout;
  };
  const first = check('changed', 'exec sleep 5', 124);
  assert.match(first, /baton-check: test slot retry recorded/);
  const log = first.match(/Log: (.+)/)[1];
  const second = check('--stage=some tests', 'exec sleep 5', 124);
  assert.match(second, /baton-check: test slot retry recorded/);
  assert.deepEqual(jsonLines(readCheckRecords(file + '.timing')).map(x => x.phase), ['wait', 'wait']);
  const worker = { name: 'worker-heavy', provider: 'codex' };
  const r = { wt: dir, timing: { phase: 'idle', start: 100 }, agent: worker.name, provider: worker.provider, total: 2, session: 'thread', n: 2, from: 0, pos: 81, checkFile: file };
  const queued = finishedRun('OS-1', r, readCheckRecords(file), 100);
  const resumed = JSON.parse(JSON.stringify(queued));
  assert.deepEqual(resumed.timing, { phase: 'idle', start: 100 });
  assert.equal(resumed.retry.checks.length, 2);
  assert.equal(resumed.wt, dir);
  assert.equal(resumed.pos, 81);
  assert.equal(resumed.from, undefined);
  assert.equal(resumed.checkFile, undefined);
  assert.deepEqual(runSession(resumed, worker), { session: 'thread' });
  assert.equal(git('show', ':resolution'), 'staged');
  assert.equal(readFileSync(`${resumed.wt}/resolution`, 'utf8'), 'more edits');
  const prompt = runPrompt(worker, {}, issue('OS-1'), false, null, null, [], 'Staged merge', resumed.retry);
  assert.ok(prompt.includes(log));
  assert.match(prompt, /Staged merge/);
  assert.match(prompt, /baton-check --wait-memory timeout 1 tools\/check '--stage=some tests'/);
  assert.doesNotMatch(check('changed', 'echo "▶ tests"; exec sleep 5', 124), /retry recorded/);
  assert.doesNotMatch(check('--stage=some tests', 'echo "FAIL: assertion"; exit 1', 1), /retry recorded/);
  assert.doesNotMatch(check('passed', 'exit 0', 0), /retry recorded/);
  assert.doesNotMatch(check('early exit', 'exit 124', 124), /retry recorded/);
  assert.match(readFileSync(log, 'utf8'), /waiting for test slots/);
  const failed = finishedRun('OS-1', r, readCheckRecords(file), 100);
  assert.equal(failed.retry, undefined);
  assert.equal(runStep(false, null, failed.n, 2), 'stuck');
});

test('slot retries release capacity, retain the footprint and resume after a delay even at maxRuns', () => {
  const active = { ...issue('OS-1', { fp: 'src/' }), status: 'in_progress' };
  const other = { ...issue('OS-2', { fp: 'lib/' }), status: 'in_progress' };
  const check = { args: ['changed'], memory: true, seconds: 600, log: '/tmp/check.log' };
  let r = { agent: 'worker', total: 0, n: 2 };
  for (let total = 1; total <= 5; total++) {
    const now = total * 1_000_000;
    const event = JSON.stringify({ ...check, run: runMark('OS-1', total) });
    r = finishedRun('OS-1', { ...r, total, n: r.n + 1 }, event, now);
    assert.equal(r.n, 2);
    const runs = { 'OS-1': r };
    assert.equal(slots([active], 1, runs), 1);
    assert.equal(whyNot(issue('OS-3', { fp: 'src/f' }), [active], () => 'done'), 'footprint overlaps OS-1');
    const step = (elapsed, issues) => runStep(false, null, r.n, 3, { at: r.retry.at, now: now + elapsed, room: slots(issues, 1, runs) });
    assert.equal(step(299_999, [active]), null);
    assert.equal(step(300_000, [active, other]), null);
    assert.equal(step(300_000, [active]), 'start');
  }
  const prompt = runPrompt({ name: 'worker' }, {}, active, false, null, null, [], '', r.retry);
  assert.match(prompt, /baton-check --wait-memory timeout 1200 tools\/check 'changed'/);
  const stale = JSON.stringify({ ...check, run: runMark('OS-1', 5) });
  for (const text of [stale, JSON.stringify({ ...check, run: runMark('OS-2', 6) }), 'waiting for test slots: 0/12 free, need 1', '']) {
    const next = finishedRun('OS-1', { ...r, total: 6, n: 3 }, text, 0);
    assert.equal(next.retry, undefined);
    assert.equal(runStep(false, null, next.n, 3), 'stuck');
  }
});

test('a slot wait cannot override a manual stop, spec or QA hold, assignment or blocker', () => {
  const active = { ...issue('OS-1'), status: 'in_progress' }, statusOf = () => 'in_progress';
  const r = { agent: 'worker', provider: 'codex' }, profiles = { agents: [{ name: 'worker', provider: 'codex' }] };
  const keep = (i) => keepRetry(i, r, profiles, statusOf);
  assert.equal(keep(active), true);
  assert.equal(keep({ ...active, status: 'in_review' }), false);
  assert.equal(keep({ ...active, agent: 'worker-heavy' }), false);
  assert.equal(keep({ ...active, properties: { 'advisor-request': '10' } }), false);
  for (const hold of [{ labels: ['needs-human'] }, { labels: ['gate:spec', 'needs-human'] }, { labels: ['qa', 'needs-human'] },
    { needs_human: true }, { assignees: [{ username: 'qa' }] }, { blockedBy: ['OS-9'] }]) {
    const i = { ...active, ...hold };
    assert.equal(keep(i), false);
    assert.equal(runStep(false, whyNot(i, [], statusOf), 2, 3, { at: 1, now: 2, room: 1 }), 'park');
  }
});

test('a completed check clears only its own wait and a quota cutoff discounts the same run once', () => {
  const run = runMark('OS-1', 4), r = { n: 2, total: 4 };
  const first = { run, args: ['changed'], seconds: 520, log: '/tmp/first.log' };
  const second = { run, args: ['release', '--stage=inventory'], seconds: 2400, log: '/tmp/second.log' };
  const records = [first, second, { ...first, seconds: 1000, log: null }].map((e) => JSON.stringify(e)).join('\n');
  const next = finishedRun('OS-1', r, records, 1234, true);
  assert.equal(next.n, 1);
  assert.deepEqual(next.retry.checks, [second]);
  const prompt = runPrompt({ name: 'worker' }, {}, issue('OS-1'), false, null, null, [], '', next.retry);
  assert.match(prompt, /baton-check timeout 3600 tools\/check 'release' '--stage=inventory'/);
  assert.doesNotMatch(prompt, /first\.log/);
});

test('Codex planning captures JSON usage and writes the final answer separately', () => {
  assert.deepEqual(codexOneShot('sol', 'medium', '/tmp/answer').slice(-6),
    ['--model', 'sol', '--json', '--output-last-message', '/tmp/answer', '-']);
});

test('Codex usage reads the latest total and distinguishes incomplete calls with no telemetry', () => {
  const line = (type, usage) => JSON.stringify({ type, usage });
  const output = ['warning', line('item.completed', { input_tokens: 999 }),
    line('turn.completed', { input_tokens: 120, cached_input_tokens: 90, output_tokens: 22, reasoning_output_tokens: 17 }),
    line('turn.failed', { input_tokens: 130, cached_input_tokens: 90, output_tokens: 26, reasoning_output_tokens: 17 }), '{"type":"turn.completed"'].join('\n');
  assert.deepEqual(codexUsage(output), { status: 'incomplete', tokens: {
    input_tokens: 130, cached_input_tokens: 90, output_tokens: 26, reasoning_output_tokens: 17,
  } });
  assert.deepEqual(codexUsage(line('turn.completed', { input_tokens: 0 })), { status: 'completed', tokens: {
    input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0,
  } });
  assert.deepEqual(codexUsage(line('turn.failed')), { status: 'incomplete', tokens: null });
  assert.deepEqual(codexUsage(''), { status: 'incomplete', tokens: null });
});

const codexStart = (thread_id) => JSON.stringify({ type: 'thread.started', thread_id });
const codexDone = (input_tokens, cached_input_tokens = 0, output_tokens = 0, reasoning_output_tokens = 0) => JSON.stringify({
  type: 'turn.completed', usage: { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens },
});

test('a Codex resume subtracts the last total of the same thread', () => {
  const history = [codexStart('worker'), codexDone(70, 40, 15, 7), codexStart('worker'), codexDone(100, 80, 24, 10),
    codexStart('advisor'), codexDone(300, 200, 80, 10)].join('\n');
  const output = [codexStart('worker'), codexDone(155, 120, 43, 16)].join('\n');
  assert.deepEqual(codexUsage(output, history, true), { status: 'completed', tokens: {
    input_tokens: 55, cached_input_tokens: 40, output_tokens: 19, reasoning_output_tokens: 6,
  } });
  assert.equal(codexUsage(output, '', true).tokens, null);
  assert.equal(codexUsage([codexStart('worker'), codexDone(95)].join('\n'), history, true).tokens, null);
  assert.equal(codexUsage([codexStart('other'), codexDone(155)].join('\n'), history, true).tokens, null);
  assert.equal(codexUsage(output, history).tokens.input_tokens, 155);
});

test('Codex quota takes the week from the main account bucket, even when the five-hour bucket is absent', () => {
  const week = { windowDurationMins: 10080, resetsAt: 1797555600, usedPercent: 21.5 };
  const short = { ...week, windowDurationMins: 300, usedPercent: 80 };
  const expected = { resetsAt: new Date(week.resetsAt * 1000).toISOString(), usedPercent: 21.5 };
  assert.deepEqual(weeklyQuota({ rateLimits: { primary: week } }), expected);
  assert.deepEqual(weeklyQuota({ rateLimits: { primary: short }, rateLimitsByLimitId: { codex: { primary: short, secondary: week } } }), expected);
  assert.equal(weeklyQuota({ rateLimits: { primary: short } }), null);
  assert.equal(weeklyQuota({ rateLimits: { limitId: 'other', primary: week } }), null);
  assert.equal(weeklyQuota({ rateLimits: { primary: { ...week, resetsAt: null } } }), null);
});

test('usage report sums unique calls by role and model inside the observed reset window', () => {
  const date = (n, time = '00:00:00') => `2026-12-${String(n).padStart(2, '0')}T${time}.000Z`;
  const sample = (n, reset, usedPercent, resetTime) => ({ at: date(n), kind: 'weekly', resetsAt: date(reset, resetTime), usedPercent });
  const call = (id, n, role, input_tokens) => ({ id, at: date(n), kind: 'call', role, model: 'test', effort: 'medium',
    status: input_tokens == null ? 'incomplete' : 'completed', tokens: input_tokens == null ? null : { input_tokens } });
  const first = sample(7, 13, 4, '00:00:30'), last = sample(10, 13, 26), old = sample(4, 6, 85);
  const data = [old, first, last, sample(14, 20, 2), call('old', 5, 'worker', 999), call('r1', 7, 'worker', 100),
    call('r1', 8, 'worker', 100), call('r2', 9, 'worker', null), call('r3', 9, 'advisor', 20), call('future', 13, 'worker', 999)];
  const report = usageSummary(jsonLines(data.map((e) => JSON.stringify(e)).join('\n') + '\n{"at":'), Date.parse(date(11)));
  assert.deepEqual(report.earliest, first);
  assert.deepEqual(report.latest, last);
  assert.equal(report.from, date(6));
  assert.deepEqual(report.roles.map((r) => [r.role, r.calls, r.incomplete, r.unreported, r.tokens.input_tokens]),
    [['worker', 2, 1, 1, 100], ['advisor', 1, 0, 0, 20]]);
  const fallback = usageSummary(data.filter((e) => e.kind === 'call'), Date.parse(date(11)));
  assert.equal(fallback.latest, undefined);
  assert.equal(fallback.roles[0].tokens.input_tokens, 1099);
});

test('usage report recovers legacy records from the issue log and counts new deltas as written', () => {
  const log = [codexStart('worker'), codexDone(50), codexStart('advisor'), codexDone(123),
    codexStart('worker'), codexDone(150), codexStart('worker'), codexDone(200),
    codexStart('worker'), codexDone(200)].join('\n');
  const at = '2026-12-13T00:00:00.000Z', now = Date.parse(at);
  const call = (id, run, input_tokens, extra = {}) => ({ id, at, kind: 'call', role: 'worker', issue: 'OS-1', run,
    status: 'completed', tokens: { input_tokens }, ...extra });
  const rows = [call('fresh', 1, 50), call('advice', 2, 123, { role: 'advisor' }), call('resume', 3, 150),
    call('ambiguous', 4, 200), call('new', 5, 25, { tokenScope: 'call' }), call('missing', 6, 600, { issue: 'OS-2' })];
  const summary = usageSummary(rows, now, (key) => key === 'OS-1' ? log : '');
  assert.deepEqual(summary.roles.map((r) => [r.role, r.calls, r.unreported, r.tokens.input_tokens]),
    [['worker', 5, 2, 175], ['advisor', 1, 0, 123]]);
});

test('the quota sampler records a sanitized snapshot that the offline report can read', async () => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { fileURLToPath } = await import('node:url');
  const dir = mkdtempSync(`${tmpdir()}/baton-usage-test-`), usage = `${dir}/codex-usage.jsonl`;
  const config = `${dir}/config.json`, cli = fileURLToPath(new URL('./usage.mjs', import.meta.url));
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  try {
    writeFileSync(`${dir}/codex`, `#!${process.execPath}
const { createInterface } = require('node:readline');
let initialized = false;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
  if (method === 'initialized') initialized = true;
  if (method === 'account/rateLimits/read' && initialized) {
    console.log(JSON.stringify({ id, result: { rateLimits: {
      primary: { windowDurationMins: 10080, usedPercent: 8, resetsAt: ${resetsAt} },
      unrelated: 'do not record',
    } } }));
  }
});
`, { mode: 0o755 });
    writeFileSync(config, JSON.stringify({ stateDir: dir }));
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, BATON_CONFIG: config };
    execFileSync(process.execPath, [cli, '--sample', usage], { env, timeout: 10_000 });
    const [snapshot] = jsonLines(readFileSync(usage, 'utf8'));
    assert.deepEqual(Object.keys(snapshot).sort(), ['at', 'kind', 'resetsAt', 'usedPercent']);
    assert.equal(snapshot.kind, 'weekly');
    assert.equal(snapshot.usedPercent, 8);
    const report = execFileSync(process.execPath, [cli], { env, encoding: 'utf8', timeout: 10_000 });
    assert.match(report, /Account: 8%/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Codex gets its thread only from the startup event, including after a baton restart', () => {
  const id = '0199a213-81c0-7800-8aa1-bbab2a035a53';
  const event = (type, thread_id) => JSON.stringify({ type, thread_id });
  assert.equal(codexThread(['warning', event('thread.started', id), '{"type":'].join('\n')), id);
  assert.equal(codexThread(event('item.completed', id)), null);
  assert.equal(codexThread(event('thread.started', '--last')), null);
  assert.equal(codexThread(''), null);
  assert.equal(codexThread('startup failed', id), id);
  assert.equal(codexThread(`Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)`, id), null);
});

test('agy worker commands, effort and one-shot calls isolate flags and resume by conversation id', () => {
  const prompt = '-task with spaces';
  assert.deepEqual(runCommand({ provider: 'agy', model: 'gemini-4-neon-high' }, null, true, hooks, prompt),
    ['agy', '--dangerously-skip-permissions', '--output-format', 'stream-json', '--disable-slash-commands', '--model', 'gemini-4-neon-high', `--print=${prompt}`]);
  assert.deepEqual(runCommand({ provider: 'agy', model: 'gemini-4-neon', agyEffort: 'high' }, 'conv-1', false, hooks, prompt, { agyCmd: ['custom-agy'] }),
    ['custom-agy', '--output-format', 'stream-json', '--disable-slash-commands', '--model', 'gemini-4-neon', '--effort', 'high', '--conversation', 'conv-1', `--print=${prompt}`]);
  const shot = agyOneShot('gemini-4-carbon-medium', 'medium');
  assert.ok(shot.includes('--input-format') && shot[shot.indexOf('--input-format') + 1] === 'text');
  assert.ok(shot.includes('--output-format') && shot[shot.indexOf('--output-format') + 1] === 'text');
  assert.ok(shot.includes('--disable-slash-commands'));
  assert.ok(!shot.includes('--dangerously-skip-permissions'));
  assert.deepEqual(shot.slice(-4), ['--model', 'gemini-4-carbon-medium', '--effort', 'medium']);
  const settings = JSON.parse(shot[shot.indexOf('--settings') + 1]);
  assert.equal(settings.toolPermission, 'strict');
  assert.ok(settings.permissions.deny.includes('command(*)') && settings.permissions.deny.includes('read_file(*)'));
  assert.ok(!agyOneShot().includes('--model') && !agyOneShot().includes('--effort'));
});

test('agy gets its conversation id only from init and drops missing conversations', () => {
  const id = '0199a213-81c0-7800-8aa1-bbab2a035a53';
  assert.equal(agySession(['warning', JSON.stringify({ event: 'init', conversation_id: id }), '{"event":'].join('\n')), id);
  assert.equal(agySession(JSON.stringify({ event: 'result', result: { status: 'ERROR', conversation_id: id } })), null);
  assert.equal(agySession(JSON.stringify({ event: 'init', conversation_id: 'not-a-uuid' })), null);
  assert.equal(agySession('startup failed', id), id);
  assert.equal(agySession(`error: conversation "${id}" not found`, id), null);
  assert.equal(agySession(JSON.stringify({ event: 'result', result: { conversation_id: id, status: 'ERROR', error: `conversation "${id}" not found` } }), id), null);
});

test('Codex events reach the tracker and both watch views, including failed commands and quota errors', async () => {
  const { say, detail } = await import('./watch.mjs');
  const item = (type, data) => JSON.stringify({ type, item: data });
  const cmd = { type: 'command_execution', command: 'npm test' };
  const start = item('item.started', cmd), end = item('item.completed', { ...cmd, aggregated_output: 'bad test', exit_code: 1 });
  const answer = item('item.completed', { type: 'agent_message', text: 'all\ndone' });
  assert.deepEqual(tail(Buffer.from([start, end, answer, ''].join('\n')), 0).out, ['Shell npm test', '✖ bad test', 'all done']);
  assert.deepEqual(say(item('item.completed', { ...cmd, exit_code: 0 })), []);
  assert.ok(detail(answer).some((s) => s.includes('done')));
  assert.ok(detail(end).some((s) => s.includes('bad test')));
  assert.equal(say(item('item.completed', { ...cmd, status: 'declined', exit_code: null }))[0].text, 'declined');
  assert.deepEqual(say(item('item.completed', { type: 'file_change', status: 'failed', changes: [{ kind: 'update', path: 'a' }] })),
    [{ kind: 'error', text: 'Patch failed: update a' }]);
  const collab = { type: 'collab_tool_call', tool: 'spawn_agent', prompt: 'check foo' };
  assert.deepEqual(say(item('item.started', collab)), [{ kind: 'tool', tool: 'spawn_agent', text: 'check foo' }]);
  assert.equal(say(item('item.completed', { ...collab, status: 'failed' }))[0].kind, 'error');
  const fail = JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit" } });
  assert.equal(say(fail)[0].kind, 'error');
  assert.equal(limitedUntil(fail, 0), 900000);
  assert.equal(limitedUntil(answer, 0), null);
});

test('agy events reach the tracker and both watch views, including failed commands and errors', async () => {
  const { say, detail } = await import('./watch.mjs');
  const init = JSON.stringify({ event: 'init', conversation_id: 'abc', init: { model: 'gemini-4-neon-high' } });
  const input = JSON.stringify({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } });
  const delta = JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'hel' } });
  const cmdStart = JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } } } });
  const cmdFail = JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', output: 'Command exited with code 7.\n\nbad test' } } });
  const cmdOk = JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', output: 'Command exited with code 0.\n\nok' } } });
  const sub = JSON.stringify({ event: 'step_update', step_update: { step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'invoke_subagent', subagent_info: { subagents: [{ type_name: 'research', role: 'Codebase Researcher' }] } } });
  const ok = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'all\ndone\n', num_turns: 2, duration_seconds: 120 } });
  const err = JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'quota exceeded', num_turns: 0, duration_seconds: 0 } });
  assert.deepEqual(tail(Buffer.from([init, input, delta, cmdStart, cmdFail, cmdOk, sub, ok, ''].join('\n')), 0).out,
    ['run_command npm test', '✖ Command exited with code 7. bad test', 'invoke_subagent research: Codebase Researcher', 'all done']);
  assert.deepEqual(say(cmdOk), []);
  assert.deepEqual(detail(init), ['', '◆ session abc · gemini-4-neon-high']);
  assert.deepEqual(detail(input), []);
  assert.deepEqual(detail(ok), ['', '● all', '  done', '', '◆ success: 2 turns, 2 min']);
  assert.deepEqual(detail(err), ['  ⎿ quota exceeded', '', '◆ error: 0 turns, 0 min']);
  assert.deepEqual(say(err), [{ kind: 'error', text: 'quota exceeded' }]);
});

test('agent env: AGENT_X becomes X and overrides, baton-only values stay out of reach of the rename', () => {
  assert.deepEqual(agentEnv({ HOME: '/h', LIFIC_API_KEY: 'baton', AGENT_LIFIC_API_KEY: 'bot', AGENT_GH_TOKEN: 't' }, { LIFIC_URL: 'u' }),
    { HOME: '/h', LIFIC_API_KEY: 'bot', GH_TOKEN: 't', LIFIC_URL: 'u' });
});

test('agent PATH: the lific wrapper first, then the tools installed in the worktree, then the inherited PATH', () => {
  assert.equal(agentPath('/b/bin', '/wt/K-1', '/usr/bin'), '/b/bin:/wt/K-1/node_modules/.bin:/usr/bin');
});

test('project setup: nothing runs without the field; with it the command runs in the new worktree; a failure parks the issue', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const wt = mkdtempSync(`${(await import('node:os')).tmpdir()}/baton-`);
  try {
    assert.equal(setup({}, 'OS-1', `${wt}/missing`, '/src'), null); // a command would have failed in a missing directory
    assert.equal(setup({ setup: 'echo "$BATON_ISSUE $BATON_SOURCE" > out\npwd >> out' }, 'OS-1', wt, '/src'), null);
    const [env, cwd] = readFileSync(`${wt}/out`, 'utf8').trim().split('\n');
    assert.equal(env, 'OS-1 /src');
    assert.equal(cwd.split('/').pop(), wt.split('/').pop());
    assert.equal(setup({ setup: 'echo one; echo two >&2; exit 3' }, 'OS-1', wt, '/src'), 'one\ntwo'); // the comment's text
    assert.match(setup({ setup: 'exit 3' }, 'OS-1', wt, '/src'), /sh/); // silent failure: the error itself
    assert.equal(setup({ setup: 'yes | head -c 5000; exit 1' }, 'OS-1', wt, '/src').length, 1500);
  } finally { rmSync(wt, { recursive: true, force: true }); }
  // The failed issue gets the human label and no run: the next tick parks it.
  assert.equal(runStep(false, whyNot(issue('OS-1', { fp: 'src/a.js' }, ['needs-human']), [], () => 'done'), 0, 3), 'park');
});

test('a worktree of a submodule repo: its own core.worktree when the extension would make it inherit the common one', async () => {
  const { mkdtempSync, rmSync, existsSync, realpathSync, writeFileSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { execFileSync } = await import('node:child_process');
  const dir = realpathSync(mkdtempSync(`${tmpdir()}/baton-`)), git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...a], { encoding: 'utf8', stdio: 'pipe' }).trim();
  try {
    for (const r of ['lib', 'app']) { execFileSync('git', ['init', '-q', `${dir}/${r}`]); writeFileSync(`${dir}/${r}/f`, 'x'); git(`${dir}/${r}`, 'add', 'f'); git(`${dir}/${r}`, 'commit', '-qm', 'a'); }
    git(`${dir}/app`, 'submodule', '--quiet', 'add', `${dir}/lib`, 'vendor/lib');
    const sub = `${dir}/app/vendor/lib`, own = (wt) => git(wt, 'config', '--worktree', '--get', 'core.worktree');
    const sound = (wt) => { assert.equal(git(wt, 'rev-parse', '--show-toplevel'), wt); assert.equal(git(wt, 'status', '--short'), ''); git(wt, 'submodule', 'status'); };

    addTree(sub, `${dir}/off`, 'HEAD'); // extension off: git ignores the common value in a linked worktree, and it stays off
    sound(`${dir}/off`);
    assert.throws(() => git(sub, 'config', '--local', '--get', 'extensions.worktreeConfig'), 'the extension is not turned on');
    git(sub, 'worktree', 'remove', '--force', `${dir}/off`);

    git(sub, 'config', 'extensions.worktreeConfig', 'true');
    git(sub, 'worktree', 'add', '-q', '--detach', `${dir}/plain`, 'HEAD'); // the bug: git sees the module's git dir as the tree
    assert.notEqual(git(`${dir}/plain`, 'rev-parse', '--show-toplevel'), `${dir}/plain`);
    addTree(sub, `${dir}/on`, 'HEAD');
    sound(`${dir}/on`);
    assert.equal(own(`${dir}/on`), `${dir}/on`);
    assert.equal(git(sub, 'rev-parse', '--show-toplevel'), sub, 'the checkout itself still works');
    git(sub, 'worktree', 'remove', '--force', `${dir}/on`);
    assert.equal(existsSync(`${dir}/on`), false);

    git(`${dir}/lib`, 'config', 'extensions.worktreeConfig', 'true'); // an ordinary repo: nothing inherited, nothing written
    addTree(`${dir}/lib`, `${dir}/plain2`, 'HEAD');
    sound(`${dir}/plain2`);
    assert.throws(() => own(`${dir}/plain2`));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('worker footprint policy follows the project, with shared paths independent of overlap', () => {
  for (const overlap of [undefined, false, true]) for (const sharedPaths of [[], ['spec/', 'notes.md']]) {
    const policy = footprintPolicy({ overlap, sharedPaths });
    assert.equal(policy.includes('spec/, notes.md'), !!sharedPaths.length);
    assert.equal(policy.includes('Add any other missing paths'), overlap === true);
    assert.equal(policy.includes('footprint-request'), overlap !== true);
    assert.ok(!policy.includes('--add-label'));
    assert.equal(policy.includes('expands the footprint automatically'), overlap !== true);
  }
});

test('a worker footprint request expands the current footprint automatically, including pending requests in the old format', () => {
  const issue = { footprint: ['src/Parser.js', 'tests/'], labels: ['needs-human'], properties: { 'footprint-request': '20' } };
  const request = { id: 20, author: 'agent', content: 'The parser spec is required.\n<!-- baton footprint request: tests/, `spec/parser/` -->' };
  const footprint = ['src/Parser.js', 'tests/', 'spec/parser/'];
  assert.deepEqual(requestedFootprint(issue, [request]), { footprint, clearHumanHold: false });
  const legacy = { ...request, content: request.content.replace('footprint request:', 'footprint:') };
  assert.deepEqual(requestedFootprint(issue, [legacy]), { footprint, clearHumanHold: true });
  assert.equal(requestedFootprint(issue, [{ ...request, author: 'maintainer' }]), null);
  assert.equal(requestedFootprint(issue, [{ ...request, id: 21 }]), null);
  assert.equal(requestedFootprint(issue, [{ ...request, content: '' }]), null);
  assert.equal(requestedFootprint({ ...issue, properties: {} }, [request]), null);
  for (const bad of ['', 'spec/../src/a.js', './spec/parser', '/tmp/spec', 'spec//parser/', 'spec/*.js', 'spec/a test.js']) {
    assert.equal(requestedFootprint(issue, [{ ...request, content: `<!-- baton footprint request: spec/new.js, ${bad} -->` }]), null, bad);
  }
});

test('an automatic footprint request parks the worker and uses the usual gates after expansion', () => {
  const waiting = meta({ status: 'todo', project_id: 1, labels: [], properties: {
    footprint: 'src/Parser.js, tests/', 'footprint-request': '20',
  } });
  const active = { ...waiting, status: 'in_progress' };
  const statusOf = () => '';
  assert.equal(whyNot(waiting, [], statusOf), 'footprint requested');
  assert.equal(runStep(true, whyNot(active, [], statusOf), 1), null);
  assert.equal(runStep(false, whyNot(active, [], statusOf), 1), 'park');
  const request = { id: 20, author: 'agent', content: '<!-- baton footprint request: tests/, spec/parser/ -->' };
  const { footprint } = requestedFootprint(waiting, [request]);
  assert.deepEqual(footprint, ['src/Parser.js', 'tests/', 'spec/parser/']);
  const expanded = { ...waiting, footprint, properties: { footprint: footprint.join(',') } };
  const held = { project_id: 1, identifier: 'APP-52', footprint: ['spec/'] };
  assert.equal(whyNot(expanded, [held], statusOf), 'footprint overlaps APP-52');
  assert.equal(whyNot(expanded, [], statusOf), null);
  assert.equal(whyNot({ ...expanded, labels: ['needs-human'] }, [], statusOf), 'needs-human');
});

test('first prompt: the agent instructions and the issue; project guidance only when the project has it', () => {
  const a = { instructions: 'You implement one issue.' }, p = { repo: 'o/r', base: 'main' }, i = { identifier: 'OS-1' };
  assert.equal(firstPrompt(a, p, i), 'You implement one issue.\n\nYour issue: OS-1. Repo o/r, base branch `main`.');
  assert.equal(firstPrompt(a, { ...p, instructions: 'Search Haxe code with Serena.' }, i),
    'You implement one issue.\n\nYour issue: OS-1. Repo o/r, base branch `main`.\n\nProject guidance:\nSearch Haxe code with Serena.');
});

test('overlaps: path prefix, directory, disjoint, empty is conservative', () => {
  assert.ok(overlaps(['src/a.js', 'test/greet.test.js'], ['src/a.js', 'test/hello.test.js']));
  assert.ok(overlaps(['src/'], ['src/b.js']));
  assert.ok(!overlaps(['src/b.js', 'test/farewell.test.js'], ['src/a.js', 'test/greet.test.js']));
  assert.ok(overlaps([], ['src/a.js']));
});

test('overlaps: shared paths count on neither side, only shared paths overlaps nothing, empty still overlaps all', () => {
  const shared = ['openspec/', 'docs/tech-debt.md'];
  const a = ['openspec/changes/a/', 'docs/tech-debt.md', 'src/a.js'], b = ['openspec', 'docs/tech-debt.md', 'src/b.js'];
  assert.ok(overlaps(a, b));
  assert.ok(!overlaps(a, b, shared));
  assert.ok(!overlaps(['docs/', 'src/a.js'], ['docs/tech-debt.md', 'src/b.js'], shared));
  assert.ok(overlaps(['docs/'], ['docs/other.md', 'src/b.js'], shared));
  assert.ok(!overlaps(['openspec/changes/a/', 'docs/tech-debt.md'], ['src/b.js'], shared));
  assert.ok(!overlaps(['docs/tech-debt.md'], ['openspec/'], shared));
  assert.ok(overlaps(['docs/tech-debt.md'], [], shared));
  assert.ok(overlaps(null, ['src/b.js'], shared));
  assert.ok(overlaps(['openspecs/x.md'], ['src/b.js', 'openspecs/'], shared)); // a sibling is not under openspec/
});

test('ready decision', () => {
  const t1 = issue('OS-1', { fp: 'src/a.js, test/greet.test.js' });
  const t3 = issue('OS-3', { fp: 'src/a.js, test/hello.test.js' });
  const t2 = issue('OS-2', { fp: 'src/b.js' });
  const lib = issue('OS-9', { fp: 'src/a.js' }, [], 'lib');
  const status = { 'OS-12': 'in_progress', 'OS-13': 'done' };
  const statusOf = (k) => status[k];
  assert.equal(whyNot(t2, [t1], statusOf), null);
  assert.equal(whyNot(lib, [t1], statusOf), null); // same path, other project
  assert.equal(whyNot(t3, [t1], statusOf), 'footprint overlaps OS-1');
  assert.equal(whyNot(t3, [t1], statusOf, ['src/a.js']), null);
  assert.equal(whyNot(t3, [t1], statusOf, [], true), null); // a project with `overlap`: the land queue and an agent merge them
  assert.deepEqual(clashes(t3, [t1, t2, t3, lib]), ['OS-1']); // not itself, not another project
  assert.equal(whyNot(issue('OS-4', { fp: 'src/c.js', bb: ['OS-12', 'OS-13'] }), [], statusOf), 'blocked by OS-12');
  assert.equal(whyNot(issue('OS-4', { fp: 'src/c.js', bb: ['OS-13'] }), [], statusOf), null);
  assert.equal(whyNot(issue('OS-5', { fp: 'src/d.js' }, ['gate:spec', 'needs-human']), [], statusOf), 'needs-human');
  // Lific's assignment: unassigned is the agents'; any person or named people keep an issue for humans.
  const t4 = issue('OS-6', { fp: 'src/e.js' });
  assert.equal(whyNot({ ...t4, needs_human: false, assignees: [] }, [], statusOf), null);
  assert.equal(whyNot({ ...t4, needs_human: true }, [], statusOf), 'for a person');
  assert.equal(whyNot({ ...t4, needs_human: true, assignees: [{ username: 'kit' }, { username: 'ann' }] }, [], statusOf), 'for @kit,@ann');
  assert.equal(runStep(false, whyNot({ ...t4, needs_human: true }, [], statusOf), 0, 3), 'park');
});

test('human notification fires once per needs-human episode', () => {
  const i = (labels, notified) => ({ labels, notified });
  assert.equal(notifyStep(i(['needs-human'], false)), 'notify');
  assert.equal(notifyStep(i(['needs-human'], true)), null);
  assert.equal(notifyStep(i([], true)), 'clear');
  assert.equal(notifyStep(i([], false)), null);
});

test('repo map: files for a small repo, directories at the deepest depth that fits for a big one', () => {
  assert.equal(repoMap(['a.js', 'src/b.js']), 'a.js\nsrc/b.js');
  const big = Array.from({ length: 5000 }, (_, n) => `pkg${n % 7}/src/mod${n % 300}/file${n}.hx`);
  const deep = repoMap(big, 40000).split('\n');
  assert.equal(deep.length, 2100); // pkgN/src/modM/ — all dirs fit
  const shallow = repoMap(big, 1000).split('\n');
  assert.deepEqual(shallow, ['pkg0/src/', 'pkg1/src/', 'pkg2/src/', 'pkg3/src/', 'pkg4/src/', 'pkg5/src/', 'pkg6/src/']);
});

test('watch: one line per tool call, quiet on clean results, loud on failures', async () => {
  const { lines } = await import('./watch.mjs');
  const use = { type: 'assistant', message: { content: [{ type: 'text', text: 'Opening the PR' },
    { type: 'tool_use', name: 'Bash', input: { description: 'Run tests', command: 'npm test' } }] } };
  const [text, tool] = lines('K-1', JSON.stringify(use), '10:20:30');
  assert.match(text, /10:20:30 K-1 Opening the PR$/);
  assert.match(tool, /10:20:30 K-1 Bash Run tests$/);
  const result = (content, is_error) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content, is_error }] } });
  assert.deepEqual(lines('K-1', result('ok 12 passed', false), ''), []);
  assert.match(lines('K-1', result([{ type: 'text', text: 'Error: boom' }], true), '')[0], /✖ Error: boom/);
  assert.match(lines('K-1', 'not json: a crash trace', '')[0], /not json: a crash trace/); // whatever the agent CLI prints raw
  assert.deepEqual(lines('K-1', JSON.stringify({ type: 'system', subtype: 'init' }), ''), []);
});

test('watch: show the configured model for active runs, including Codex runs started before the change', async () => {
  const { activeRunLabels, runModel } = await import('./watch.mjs');
  const runs = {
    'OS-1': { pid: 1, from: 0, total: 2, agent: 'worker', usage: { model: 'terra', effort: 'medium' } },
    'OS-2': { pid: 2, from: 50, total: 1, agent: 'advisor', model: 'astra', effort: 'high' },
    'OS-3': { pid: 3, total: 1, agent: 'worker', model: 'sol' },
    'OS-4': { pid: 4, from: 0, total: 2, agent: 'worker' },
  };
  assert.deepEqual(activeRunLabels(runs), ['◆ OS-1 · run #2 · worker · terra · medium', '◆ OS-2 · run #1 · advisor · astra · high']);
  assert.deepEqual(activeRunLabels(runs, 'OS-2'), ['◆ OS-2 · run #1 · advisor · astra · high']);
  assert.deepEqual(activeRunLabels(runs, 'OS-3'), []);
  assert.equal(runModel({ model: 'opus' }), 'opus');
});

test('watch: detailed view shows the skill, the command, the head of a result, full text and the outcome', async () => {
  const { detail, say } = await import('./watch.mjs');
  const ev = (type, content, extra = {}) => JSON.stringify({ type, message: { content }, ...extra });
  assert.deepEqual(detail(ev('assistant', [{ type: 'tool_use', name: 'Skill', input: { skill: 'herdr', args: 'x' } }])), ['', '● Skill(herdr)']);
  assert.deepEqual(detail(ev('assistant', [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test\nls', description: 'Run tests' } }])), ['', '● Bash(npm test', '    ls)']);
  assert.deepEqual(detail(ev('user', [{ type: 'tool_result', content: [{ type: 'text', text: '1\n2\n3\n4\n5\n6' }] }])), ['  ⎿ 1', '    2', '    3', '    4', '    … +2 lines']);
  assert.deepEqual(detail(ev('user', [{ type: 'tool_result', content: '' }])), ['  ⎿ (no output)']);
  assert.deepEqual(detail(ev('assistant', [{ type: 'text', text: 'Done.\nNext.' }], { parent_tool_use_id: 't1' })), ['', '  ● Done.', '    Next.']);
  assert.deepEqual(detail(JSON.stringify({ type: 'result', subtype: 'success', num_turns: 12, duration_ms: 180000, total_cost_usd: 1.234 })), ['', '◆ success: 12 turns, 3 min, $1.23']);
  assert.deepEqual(detail(ev('user', [{ type: 'text', text: 'Base directory\n# Skill\nbody' }])), ['  Base directory', '  # Skill', '  … +1 lines']);
  assert.deepEqual(detail('not json'), ['not json']);
  assert.deepEqual([detail(''), detail(ev('user', 'typed text')), say(ev('user', 'typed text'))], [[], [], []]);
});

test('run log: complete new lines only, readable form, nothing for noise', () => {
  const ev = (content) => JSON.stringify({ type: 'assistant', message: { content } });
  const log = Buffer.from([ev([{ type: 'text', text: 'Читаю задачу' }]), JSON.stringify({ type: 'system', subtype: 'init' }),
    ev([{ type: 'tool_use', name: 'Bash', input: { description: 'Run tests' } }]), '{"type":"assistant","message":{"content":[{"type":"te'].join('\n'));
  const first = tail(log, 0);
  assert.deepEqual(first.out, ['Читаю задачу', 'Bash Run tests']);
  assert.equal(log.subarray(first.pos).toString(), '{"type":"assistant","message":{"content":[{"type":"te'); // the unfinished line waits
  assert.deepEqual(tail(log, first.pos), { pos: first.pos, out: [] });
});

test('fresh label: rerun when idle, wait while a run is active, defer to assignment when parked', () => {
  const i = (labels) => ({ labels });
  assert.equal(freshStep(i([]), true, 0), null);
  assert.equal(freshStep(i(['fresh']), true, 0), 'rerun');
  assert.equal(freshStep(i(['fresh']), true, 1), 'wait');
  assert.equal(freshStep(i(['fresh', 'needs-human']), false, 0), 'on-assign');
});

test('who runs next: the agent the issue names, else the one that ran it last, else the base worker', () => {
  assert.equal(holder({ agent: 'reviewer' }, { agent: 'worker' }), 'reviewer'); // handed on
  assert.equal(holder({ agent: null }, { agent: 'reviewer' }), 'reviewer');
  assert.equal(holder({ agent: null }, undefined), 'worker'); // set active by hand
});

test('wave: orchestrator reply -> picks; unknown keys and agents, repeats and prose dropped', () => {
  const out = 'Starting two:\n- OS-1 `worker`\nOS-2: Reviewer.\nOS-1 reviewer\nOS-3 nobody\nOS-9 worker\n';
  assert.deepEqual(picks(out, ['OS-1', 'OS-2', 'OS-3'], ['worker', 'reviewer']), [{ key: 'OS-1', agent: 'worker' }, { key: 'OS-2', agent: 'reviewer' }]);
  assert.deepEqual(picks('nothing to start', ['OS-1'], ['worker']), []);
});

test('wave: an empty wave logs the orchestrator reply on one line, capped', () => {
  assert.equal(reason('OS-1 needs a decision first.\n\n  Too vague.\n'), 'OS-1 needs a decision first. Too vague.');
  assert.equal(reason(' \n'), 'empty reply');
  assert.equal(reason('x'.repeat(500)).length, 300);
});

test('wave: the orchestrator and advisor are excluded from issue assignments', () => {
  const w = { name: 'worker' }, o = { name: 'orchestrator' }, b = { name: 'boss' }, advisor = { name: 'advisor' };
  assert.deepEqual(team([w, o, b, advisor]), { o, advisor, agents: [w, b] });
  assert.deepEqual(team([w, o, b, advisor], 'boss'), { o: b, advisor, agents: [w, o] });
  assert.deepEqual(team([w, advisor], 'advisor'), { o: undefined, advisor, agents: [w] });
  assert.deepEqual(team([w], 'boss'), { o: undefined, advisor: undefined, agents: [w] });
});

test('advisor: only a pending worker consultation selects the advisor and parked consultations return to worker', () => {
  const worker = { name: 'worker' }, advisor = { name: 'advisor' }, reviewer = { name: 'reviewer' };
  const profiles = team([worker, advisor, reviewer]), pending = { properties: { 'advisor-request': '42' } };
  const advisorRun = { agent: 'advisor' };
  assert.equal(advisorRequest(pending), 42);
  assert.equal(advisorRequest({ properties: { 'advisor-request': '3.5' } }), null);
  assert.deepEqual(issueAgent(pending, { agent: 'worker' }, profiles), { name: 'advisor', agent: advisor });
  assert.deepEqual(issueAgent({ ...pending, agent: 'reviewer' }, { agent: 'worker' }, profiles), { name: 'reviewer', agent: reviewer });
  assert.deepEqual(issueAgent({ agent: 'advisor' }, undefined, profiles), { name: 'advisor', agent: undefined });
  assert.deepEqual(issueAgent({}, advisorRun, profiles), { name: 'worker', agent: worker });
  assert.equal(consulting(pending, { agent: 'worker' }), true);
  assert.equal(consulting({}, advisorRun), true);
  assert.equal(consulting({}, { agent: 'worker' }), false);
});

test('advisor: a separate session leaves the worker thread available across attempts and a restart', () => {
  const worker = { name: 'worker', provider: 'codex' }, advisor = { name: 'advisor', provider: 'agy' };
  const working = { agent: 'worker', provider: 'codex', session: 'worker-thread' };
  const toAdvisor = runSession(working, advisor);
  assert.deepEqual(toAdvisor, { session: null, workerSession: { agent: 'worker', provider: 'codex', session: 'worker-thread' } });
  const advising = JSON.parse(JSON.stringify({ ...toAdvisor, agent: 'advisor', provider: 'agy', session: 'advisor-thread' }));
  assert.deepEqual(runSession(advising, advisor), toAdvisor);
  assert.deepEqual(runSession(advising, worker), { session: 'worker-thread' });
  assert.deepEqual(runSession(advising, { ...worker, provider: 'claude' }), { session: null });
  assert.deepEqual(runSession(working, { ...worker, name: 'reviewer' }), { session: null });
  const old = { ...advising, workerSession: { provider: 'codex', session: 'worker-thread' } };
  assert.deepEqual(runSession(old, worker), { session: 'worker-thread' });
});

test('both worker variants can consult across providers and resume their own thread', () => {
  const worker = { name: 'worker', provider: 'codex' }, advisor = { name: 'advisor', provider: 'agy' };
  for (const name of ['worker-focused', 'worker-heavy']) {
    const variant = { ...worker, name }, profiles = team([worker, variant, advisor]);
    const request = { agent: name, properties: { 'advisor-request': '42' } };
    assert.deepEqual(issueAgent(request, undefined, profiles), { name: 'advisor', agent: advisor });
    const working = { agent: name, provider: 'codex', session: 'variant-thread' };
    const saved = { ...runSession(working, advisor), agent: 'advisor', provider: 'agy' };
    assert.equal(holder({}, saved), name);
    assert.ok(consulting({}, saved));
    assert.deepEqual(issueAgent({}, saved, profiles), { name, agent: variant });
    assert.deepEqual(runSession(saved, variant), { session: 'variant-thread' });
    assert.deepEqual(runSession(saved, worker), { session: null });
    const prompt = runPrompt(variant, {}, { identifier: 'OS-1' }, false, undefined, 42);
    assert.match(prompt, /advisor-request=<COMMENT-ID>/);
    assert.match(prompt, /configured default model and reasoning effort/);
  }
});

test('project guidance distinguishes missing, non-regular and unavailable base instructions', () => {
  assert.match(guidance('main'), /could not refresh/);
  assert.match(guidance('main', 'abc', ''), /No root AGENTS.md on origin\/main at abc/);
  assert.match(guidance('main', 'abc', '120000 blob def\tAGENTS.md'), /Do not follow a link/);
  assert.match(guidance('main', 'abc', '100755 blob def\tAGENTS.md'), /git show abc:AGENTS.md/);
});

test('reused worktrees get pinned base guidance without disturbing a merge or the landing base', async (t) => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(`${(await import('node:os')).tmpdir()}/baton guidance `);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = dir + '/remote', src = dir + '/src', wt = dir + '/issue';
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 5000 }).trim();
  git(dir, 'init', '-b', 'release/test', remote);
  writeFileSync(remote + '/AGENTS.md', 'Old policy');
  git(remote, 'add', '.');
  git(remote, 'commit', '-m', 'old');
  git(dir, 'clone', remote, src);
  git(src, 'worktree', 'add', '-b', 'issue', wt);
  const old = git(wt, 'rev-parse', 'HEAD');
  writeFileSync(src + '/incoming', 'upstream');
  git(src, 'add', '.');
  git(src, 'commit', '-m', 'incoming');
  git(wt, 'merge', '--no-commit', '--no-ff', 'release/test');
  writeFileSync(wt + '/AGENTS.md', 'Local edits');
  const fetchHead = git(wt, 'rev-parse', '--path-format=absolute', '--git-path', 'FETCH_HEAD');
  writeFileSync(fetchHead, 'saved fetch');
  const state = () => [git(wt, 'rev-parse', 'HEAD', 'MERGE_HEAD', 'origin/release/test'), git(wt, 'write-tree'),
    readFileSync(fetchHead, 'utf8'), readFileSync(wt + '/AGENTS.md', 'utf8'), readFileSync(wt + '/incoming', 'utf8')];
  const before = state();
  assert.match(projectGuidance('release/test', wt), new RegExp(old));
  writeFileSync(remote + '/AGENTS.md', 'New policy');
  git(remote, 'commit', '-am', 'new');
  const current = git(remote, 'rev-parse', 'HEAD');
  const hooks = { codex: [], claude: '{}', agy: [] };
  const prompt = 'Continue.\n$HOME "$(exit 1)" *';
  for (const provider of ['codex', 'claude', 'agy']) {
    const first = provider === 'claude';
    const argv = runCommand({ provider, name: 'worker' }, 'session', first, hooks, prompt);
    const echo = [process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--'];
    const [bin, ...args] = withGuidance([...echo, ...argv], 'release/test');
    const result = JSON.parse(execFileSync(bin, args, { cwd: wt, encoding: 'utf8', timeout: 5000 }));
    assert.deepEqual(result.slice(0, -1), argv.slice(0, -1));
    assert.ok(result.at(-1).startsWith(argv.at(-1) + '\n\n'));
    assert.ok(result.at(-1).includes(`git show ${current}:AGENTS.md`));
    assert.match(result.at(-1), /over stale root instructions/);
  }
  assert.equal(git(wt, 'show', current + ':AGENTS.md'), 'New policy');
  assert.equal(git(wt, 'rev-parse', 'refs/worktree/baton-guidance'), current);
  assert.equal(git(src, 'for-each-ref', 'refs/worktree/baton-guidance'), '');
  git(remote, 'rm', 'AGENTS.md');
  git(remote, 'commit', '-m', 'remove');
  assert.match(projectGuidance('release/test', wt), /No root AGENTS.md/);
  git(src, 'remote', 'set-url', 'origin', dir + '/missing');
  assert.match(projectGuidance('release/test', wt), /could not refresh/);
  assert.deepEqual(state(), before);
});

test('worker prompts limit context and offer a one-way hand-off even across providers', () => {
  const i = { identifier: 'OS-1' }, heavy = { name: 'worker-heavy', provider: 'claude' };
  const escalation = /lific issue update OS-1 --set agent=worker-heavy/;
  for (const provider of ['codex', 'claude', 'agy']) {
    const focused = { name: 'worker-focused', provider, instructions: 'Work.' };
    for (const first of [true, false]) {
      const result = runPrompt(focused, {}, i, first, undefined, undefined, [focused, heavy], 'The renderer probe already passed.\n');
      assert.match(result, /Write project and agent instructions in English\. Write every new Lific issue title and description in Russian/);
      assert.match(result, /baton-check timeout 1200 npm test/);
      assert.match(result, /Haxe builds.*baton-check --wait-memory/);
      assert.match(result, /test slot retry recorded.*valid run ending.*needs-human.*gate:spec and human QA/);
      assert.match(result, /baton-context save.*Markdown on stdin/);
      assert.match(result, /After context compaction, use `baton-context show`/);
      assert.match(result, /Worker checkpoint.*\nThe renderer probe already passed/);
      assert.match(result, /Use the project's code lookup rules/);
      assert.match(result, escalation);
    }
    assert.match(runPrompt(focused, {}, i, false), /lific comment list OS-1 --limit 10.*--offset/);
    assert.doesNotMatch(runPrompt(focused, {}, i, false), escalation);
    assert.doesNotMatch(runPrompt(heavy, {}, i, false, undefined, undefined, [focused, heavy]), escalation);
    assert.deepEqual(runSession({ agent: focused.name, provider, session: 'focused-session' }, heavy), { session: null });
  }
});

test('orchestrator prioritizes high-risk tasks for heavy workers without overriding project rules or parked assignments', async () => {
  const { readFileSync } = await import('node:fs');
  const { instructions } = JSON.parse(readFileSync('agents/orchestrator.json', 'utf8'));
  assert.match(instructions, /Follow the project's rules first/);
  assert.match(instructions, /worker-heavy immediately when listed.*filesystem security.*transactions.*races.*across subsystems/);
  assert.match(instructions, /When resuming a parked issue.*keep that worker/);
  assert.match(instructions, /disjoint footprints.*overlapping tasks to fill free slots/);
});

test('workers triage incidental findings before reporting defects, including on resume', async () => {
  const { readFileSync } = await import('node:fs');
  const worker = JSON.parse(readFileSync('agents/worker.json', 'utf8'));
  for (const a of agentProfiles([worker], 'codex')) for (const first of [true, false]) {
    const prompt = runPrompt(a, {}, issue('OS-1'), first);
    assert.doesNotMatch(prompt, /An unrelated problem or an improvement idea: a separate issue/);
    assert.match(prompt, /introduced or worsened by this branch/);
    assert.match(prompt, /small related fixes.*pre-existing/);
    assert.match(prompt, /After a clean review.*independent pre-existing.*unsafe delivery/);
    assert.match(prompt, /same root cause survives two fixes.*advisor/);
    assert.match(prompt, /baton-check --review/);
    assert.match(prompt, /optional ideas.*unconfirmed.*comment only/);
    assert.match(prompt, /significant independent problem.*same root cause.*why separate work is necessary/);
    assert.match(prompt, /safe delivery.*lific search.*lific issue report/);
  }
});

test('advisor: pass the exact request and accept a matching answer only from the current advisor run', () => {
  const i = { identifier: 'OS-1', properties: { 'advisor-request': '42' } };
  const r = { agent: 'advisor', advisorRequest: 42, total: 8 };
  const request = { id: 42, author: 'bot', content: 'How should we migrate? See db/schema.sql.' };
  const answer = { id: 45, author: 'bot', content: `Use a two-phase migration.\n<!-- baton advisor: 42 -->\n${runMark(i.identifier, r.total)}` };
  const others = [
    { ...answer, id: 44, author: 'human' },
    { ...answer, id: 43, content: answer.content.replace('run 8', 'run 7') },
    { ...answer, id: 46, content: answer.content.replace('advisor: 42', 'advisor: 41') },
  ];
  assert.deepEqual(consultation(i, r, [...others, request], 'bot'), { request, answer: undefined });
  assert.deepEqual(consultation(i, r, [...others, answer, request], 'bot'), { request, answer });
  assert.equal(consultation(i, r, [{ ...request, author: 'human' }], 'bot').request, undefined);
  const project = { repo: 'project', base: 'main' };
  const prompt = runPrompt({ name: 'advisor', instructions: 'Consult.' }, project, i, true, request, undefined, [], 'An unrelated checkpoint');
  assert.match(prompt, /Lific comment 42.*How should we migrate\?/s);
  assert.match(prompt, /<!-- baton advisor: 42 -->/);
  assert.doesNotMatch(prompt, /footprint policy/);
  assert.doesNotMatch(prompt, /An unrelated checkpoint/);
  const resume = runPrompt({ name: 'worker' }, project, i, false, undefined, 42);
  assert.match(resume, /Continue issue OS-1/);
  assert.match(resume, /advisor-request=<COMMENT-ID>/);
  assert.match(resume, /Read the advice marked `<!-- baton advisor: 42 -->`/);
});

test('wave: a change of the open issues is a change of the snapshot; footprint estimates and comments are not', () => {
  const a = issue('OS-1', { fp: 'src/a.js' });
  assert.equal(snapshot([a]), snapshot([issue('OS-1', { fp: 'src/a.js' })]));
  assert.notEqual(snapshot([a]), snapshot([{ ...a, status: 'done' }]));
  assert.notEqual(snapshot([a]), snapshot([{ ...a, agent: 'reviewer' }]));
  assert.notEqual(snapshot([a]), snapshot([{ ...a, blockedBy: ['OS-2'] }]));
  assert.notEqual(snapshot([a]), snapshot([{ ...a, sort_order: 2 }])); // a new board order
  assert.notEqual(snapshot([a]), snapshot([{ ...a, properties: { 'advisor-request': '42' } }]));
  assert.equal(snapshot([a]), snapshot([{ ...a, said: ['sergey: follow upstream'] }])); // a comment ends only its own issue's refusal
});

test('wave: what a wave did not start stays out of the offer until the issues change or a person comments on it', () => {
  const a = { ...issue('OS-1'), said: [] }, b = { ...issue('OS-2'), said: ['sergey: later'] }, c = { ...issue('OS-3'), said: [] };
  const r = refuse({}, [a, b, c], ['OS-1']);
  assert.deepEqual(Object.keys(r), ['OS-2', 'OS-3']); // the started one is not refused
  assert.deepEqual(Object.keys(refuse(r, [{ ...issue('OS-4'), said: [] }], [])), ['OS-2', 'OS-3', 'OS-4']); // refusals add up
  const saidNow = { 'OS-2': JSON.stringify(['sergey: later']), 'OS-3': JSON.stringify([]) };
  assert.deepEqual(stillRefused(r, true, (k) => saidNow[k]), r);
  assert.deepEqual(stillRefused(r, false, (k) => saidNow[k]), {}); // the issues changed: everything is offered again
  assert.deepEqual(Object.keys(stillRefused(r, true, (k) => k === 'OS-3' ? JSON.stringify(['sergey: start it']) : saidNow[k])), ['OS-2']);
});

test('wave: the orchestrator fixes the board for issues it leaves out: a blocker link or a person, never a cycle', () => {
  const open = [issue('OS-1'), issue('OS-2'), issue('OS-3', { bb: ['OS-1'] }), issue('OS-4')];
  const keys = ['OS-1', 'OS-2', 'OS-4'];
  assert.deepEqual(fixes('OS-2 after OS-1: same work as OS-1\n`OS-4 human`: choose the target platform', keys, open),
    [{ key: 'OS-2', after: 'OS-1', why: 'same work as OS-1' }, { key: 'OS-4', why: 'choose the target platform' }]);
  assert.deepEqual(fixes('OS-1 after OS-3: OS-3 first', keys, open), []); // OS-3 waits on OS-1 already
  assert.deepEqual(fixes('OS-2 after OS-4\nOS-4 after OS-2', keys, open), [{ key: 'OS-2', after: 'OS-4', why: 'no reason given' }]); // nor a new one
  assert.deepEqual(fixes('OS-2 after OS-2', keys, open), []);
  assert.deepEqual(fixes('OS-2 after OS-77: closed long ago', keys, open), []); // not an open issue
  assert.deepEqual(fixes('OS-3 human: not offered\nOS-1 worker\nnothing to start', keys, open), []); // not offered; picks and prose are not fixes
  assert.deepEqual(fixes('OS-1 human: a\nOS-1 after OS-2: b', keys, open), [{ key: 'OS-1', why: 'a' }]); // one fix per issue
});

test('wave: an unresolved duplicate can be referred to a person and a cancelled duplicate cannot park the original', () => {
  const original = { ...issue('OS-1', { fp: 'src/menu.js' }), duplicated_by: ['OS-9'] };
  const cancelled = { ...issue('OS-9'), status: 'cancelled' };
  const open = [original, issue('OS-2'), cancelled], offeredKeys = ['OS-1', 'OS-2'];
  assert.deepEqual(fixes('OS-2 duplicate OS-1: same error\nOS-1 duplicate OS-9: same error', offeredKeys, open),
    [{ key: 'OS-2', duplicate: 'OS-1', why: 'same error' }]);
  assert.match(offered(original, 'o/r', undefined, () => 'cancelled'), /OS-9 \(cancelled\)/);
});

test('wave: free slots are filled while other issues run; the offer skips what overlaps work in progress', () => {
  const run = { ...issue('OS-1', { fp: 'src/a.js' }), status: 'in_progress' };
  const rev = { ...issue('OS-2', { fp: 'src/r.js' }), status: 'in_review' };
  assert.equal(slots([run, rev, issue('OS-3')], 3), 2); // in_review waits for a review, not a run: no slot
  assert.equal(slots([run, { ...run, identifier: 'OS-4' }], 2), 0);
  assert.equal(slots([], 5), 5);
  const todo = [issue('OS-5', { fp: 'src/a.js' }), issue('OS-6', { fp: 'src/r.js/x' }), issue('OS-7', { fp: 'src/b.js' }),
    issue('OS-8', { fp: 'src/c.js' }), issue('OS-9', { fp: 'src/d.js' }), issue('OS-10', { fp: 'src/a.js' })];
  const ok = (i) => !whyNot(i, [run, rev], () => 'done'), keys = (l) => l.map((i) => i.identifier);
  assert.deepEqual(keys(offer(todo, ok, () => false, 2)), ['OS-7', 'OS-8']); // an overlapping one does not take a place in the window
  assert.deepEqual(keys(offer(todo, ok, (i) => i.identifier === 'OS-9', 1)), ['OS-9', 'OS-7']); // parked: always offered, first
  assert.deepEqual(keys(offer(todo, ok, (i) => i.identifier === 'OS-10', 5)), ['OS-7', 'OS-8', 'OS-9']); // a parked one overlapping work waits too
  const asked = [];
  offer(todo, (i) => (asked.push(i.identifier), ok(i)), () => false, 1);
  assert.deepEqual(asked, ['OS-5', 'OS-6', 'OS-7']); // ok (it may estimate a footprint) only while the window is not full

});

test('wave: the window is filled greedily in board order with issues that overlap neither work nor each other', () => {
  const run = { ...issue('OS-1', { fp: 'src/a.js' }), status: 'in_progress' };
  const todo = [issue('OS-2', { fp: 'src/p/x.js' }), issue('OS-3', { fp: 'src/p/' }), issue('OS-4', { fp: 'src/p/x.js' }),
    issue('OS-5', { fp: 'src/a.js' }), issue('OS-6', { fp: 'src/b.js' }), issue('OS-7', { fp: 'src/p' }), issue('OS-8', { fp: 'src/c.js' })];
  const ok = (i, taken) => !whyNot(i, [run, ...taken], () => 'done'), keys = (l) => l.map((i) => i.identifier);
  assert.deepEqual(keys(offer(todo, ok, () => false, 3)), ['OS-2', 'OS-6', 'OS-8']); // OS-3, OS-4, OS-7 clash with OS-2, OS-5 with work
  assert.deepEqual(keys(offer(todo.slice(1), ok, () => false, 2)), ['OS-3', 'OS-6']); // a skipped one stays first next wave
  assert.deepEqual(keys(offer(todo, ok, (i) => i.identifier === 'OS-4', 2)), ['OS-4', 'OS-2', 'OS-6']); // parked: offered anyway
});

test('wave: in a project with `overlap`, overlapping issues are offered side by side and the orchestrator is told what they share', () => {
  const run = { ...issue('OS-1', { fp: 'src/a.js' }), status: 'in_progress' };
  const todo = [issue('OS-2', { fp: 'src/a.js' }), issue('OS-3', { fp: 'src/a.js, src/b.js' }), issue('OS-4', { fp: 'src/c.js' })];
  const ok = (i, taken) => !whyNot(i, [run, ...taken], () => 'done', [], true), keys = (l) => l.map((i) => i.identifier);
  const waiting = offer(todo, ok, () => false, 3);
  assert.deepEqual(keys(waiting), ['OS-2', 'OS-3', 'OS-4']);
  const i = { ...waiting[1], title: 'T', shares: clashes(waiting[1], [run, ...waiting]) };
  assert.equal(offered(i, 'o/r', undefined, () => 'done'),
    '## OS-3 [o/r] T\nstatus: todo (not started); labels: -; footprint: src/a.js, src/b.js (overlaps OS-1, OS-2); blockers: none\n');
});

test('soft overlap prefers disjoint work beyond the window, filling spare places in board order', () => {
  const held = [issue('OS-1', { fp: 'src/a.js' }), issue('OS-2', { fp: 'src/shared' })];
  const todo = ['src/a.js', 'src/b.js', 'src/b.js', 'src/shared', 'src/c.js'].map((fp, n) => issue('OS-' + (n + 3), { fp }));
  todo.push(issue('OTHER-1', { fp: 'src/a.js' }, [], 'other'));
  const prefer = (i, taken) => !clashes(i, [...held, ...taken], ['src/shared']).length;
  const offeredKeys = (max, parked = () => false) => offer(todo, () => true, parked, max, prefer).map(i => i.identifier);
  assert.deepEqual(offeredKeys(3), ['OS-4', 'OS-6', 'OS-7']);
  assert.deepEqual(offeredKeys(5), ['OS-4', 'OS-6', 'OS-7', 'OTHER-1', 'OS-3']);
  assert.deepEqual(offeredKeys(2, i => i === todo[2]), ['OS-5', 'OS-6', 'OS-7']);
  assert.deepEqual(offer(todo.slice(0, 1), () => true, () => false, 1, prefer), todo.slice(0, 1));
  assert.deepEqual(offer(todo, i => i !== todo[0], () => false, 6, prefer).at(-1), todo[2]);
});

test('soft overlap does not trigger extra footprint estimates after filling the fallback window', () => {
  const todo = [issue('OS-1', { fp: 'src/a' }), issue('OS-2'), issue('OS-3', { fp: 'src/b' })];
  const asked = [];
  const waiting = offer(todo, i => (asked.push(i.identifier), true), () => false, 1, i => i !== todo[0]);
  assert.deepEqual(asked, ['OS-1', 'OS-3']);
  assert.deepEqual(waiting, [todo[2]]);
});

test('wave: a round that started nothing is asked again from the top after each pause, a limited number of times', () => {
  const pauses = [60, 300];
  assert.equal(again(0, 9999, pauses), false); // the last wave started something, something runs, or no round is over
  assert.equal(again(1, 59, pauses), false);
  assert.equal(again(1, 60, pauses), true);
  assert.equal(again(2, 60, pauses), false);
  assert.equal(again(2, 300, pauses), true);
  assert.equal(again(3, 9999, pauses), false); // out of retries: the answer stands until the issues change
  assert.equal(again(1, 9999, []), false); // waveRetrySec: [] turns it off
});

test('wave: a waiting issue is shown with its blockers and their status, whatever its description says', () => {
  const i = { ...issue('APP-158', { fp: 'src/a.js', bb: ['APP-157', 'LIB-3'] }, ['mobile']), title: 'Screen', description: 'Waits for APP-157.' };
  assert.equal(offered(i, 'o/r', undefined, () => 'done'),
    '## APP-158 [o/r] Screen\nstatus: todo (not started); labels: mobile; footprint: src/a.js; blockers: APP-157 (done), LIB-3 (done)\nWaits for APP-157.');
  assert.equal(offered({ ...issue('OS-1', { fp: '' }), title: 'T', said: ['sergey: go'] }, 'o/r', { agent: 'worker' }, () => 'done'),
    '## OS-1 [o/r] T\nstatus: started earlier by worker, parked; labels: -; footprint: -; blockers: none\n' +
    '\nComments from people since (latest last; they may settle what the description leaves open):\n- sergey: go');
});

test('wave: the orchestrator sees what people commented, not the agents, latest last', () => {
  const c = (author, content, created_at) => ({ author, content, created_at });
  const cs = [c('sergey', 'second\n\nline', '2026-01-02'), c('agent', 'PR opened', '2026-01-03'), c('sergey', 'first', '2026-01-01')];
  assert.deepEqual(said(cs, 'agent'), ['sergey: first', 'sergey: second line']);
  assert.deepEqual(said(cs, 'agent', 1), ['sergey: second line']);
  assert.equal(said([c('sergey', 'x'.repeat(900), '2026-01-01')], 'agent')[0].length, 'sergey: '.length + 600);
  assert.deepEqual(said([], 'agent'), []);
});

test('a running agent hears comments newer than the last one it saw, not its own run\'s, oldest first', () => {
  const c = (id, author, content) => ({ id, author, content }), me = runMark('OS-1', 3);
  const cs = [c(9, 'sergey', 'also X'), c(8, 'agent', `PR opened\n\n${me}`), c(7, 'sergey', 'use Y'), c(5, 'sergey', 'old')];
  assert.deepEqual(news(cs, 5, me, 'agent'), { since: 9, said: ['sergey: use Y', 'sergey: also X'] });
  assert.deepEqual(news([c(8, 'agent', `PR opened\n\n${me}`)], 7, me, 'agent'), { since: 8, said: [] }); // its own comment only moves `since`
  assert.deepEqual(news(cs, 9, me, 'agent'), { since: 9, said: [] });
  assert.deepEqual(news([], 0, me, 'agent'), { since: 0, said: [] });
  // the agents share one tracker user: another issue's agent, or an earlier run of this one, is heard
  const other = c(10, 'agent', `not needed, cancelled\n\n${runMark('SPR-2', 1)}`);
  assert.deepEqual(news([other], 9, me, 'agent').said, [`agent: ${other.content}`]);
  assert.deepEqual(news([c(10, 'agent', `x\n\n${runMark('OS-1', 2)}`), c(11, 'agent', 'unmarked')], 9, me, 'agent').said.length, 2);
  assert.notEqual(news([c(10, 'agent', `x\n\n${runMark('OS-1', 31)}`)], 9, me, 'agent').said.length, 0); // run 31 is not run 3
  assert.equal(news([c(10, 'sergey', `quoting ${me}`)], 9, me, 'agent').said.length, 1); // a person is always heard
});

test('agents\' lific: marks the content of comment add, in every spelling, and nothing else', () => {
  const m = '<!-- m -->', x = 'hi\n\n<!-- m -->';
  assert.deepEqual(marked(['comment', 'add', 'OS-1', '--content=hi'], m), ['comment', 'add', 'OS-1', `--content=${x}`]);
  assert.deepEqual(marked(['comment', 'add', '--content', 'hi', 'OS-1'], m), ['comment', 'add', '--content', x, 'OS-1']);
  assert.deepEqual(marked(['--json', 'comment', 'add', 'OS-1', '-c', 'hi'], m), ['--json', 'comment', 'add', 'OS-1', '-c', x]);
  assert.deepEqual(marked(['comment', 'add', 'OS-1', '-chi'], m), ['comment', 'add', 'OS-1', `-c${x}`]);
  assert.deepEqual(marked(['comment', 'list', 'OS-1', '-c', 'hi'], m), ['comment', 'list', 'OS-1', '-c', 'hi']);
  assert.deepEqual(marked(['issue', 'create', '--description=hi'], m), ['issue', 'create', '--description=hi']);
  assert.deepEqual(marked(['comment', 'add', 'OS-1', '--content=hi'], undefined), ['comment', 'add', 'OS-1', '--content=hi']); // not in a run
});

test('agents\' lific wrapper: runs the tracker CLI on the HTTP backend with the run\'s mark, passes its exit code', async () => {
  const { mkdtempSync, writeFileSync, chmodSync, symlinkSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(`${tmpdir()}/baton-lific-`), fake = `${dir}/real-lific.cjs`, wrap = `${dir}/lific`;
  // as baton lays it out: lific -> lific.cjs, in a directory under a "type": "module" package.json (state/ in baton's repo)
  writeFileSync(`${dir}/package.json`, '{ "type": "module" }');
  writeFileSync(fake, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 3;\n`); chmodSync(fake, 0o755);
  writeFileSync(`${dir}/lific.cjs`, lificWrapper(process.execPath, fake)); chmodSync(`${dir}/lific.cjs`, 0o755); symlinkSync('lific.cjs', wrap);
  const r = spawnSync(wrap, ['comment', 'add', 'OS-1', '--content=it\'s "done"'], { env: { BATON_RUN: runMark('OS-1', 2) }, encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.deepEqual(JSON.parse(r.stdout), ['--backend', 'http', 'comment', 'add', 'OS-1', '--content=it\'s "done"\n\n<!-- baton OS-1 run 2 -->']);
});

async function reportTracker(t, initial = []) {
  const { execFile } = await import('node:child_process'), { promisify } = await import('node:util');
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs'), { tmpdir } = await import('node:os');
  const dir = mkdtempSync(`${tmpdir()}/baton-report-`), fake = `${dir}/tracker.cjs`, wrap = `${dir}/lific.cjs`, log = `${dir}/issues.jsonl`;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(log, initial.map((row) => JSON.stringify(row) + '\n').join(''));
  writeFileSync(fake, `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(5), log = ${JSON.stringify(log)};
const rows = () => readFileSync(log, 'utf8').split('\\n').filter(Boolean).map(JSON.parse);
const option = (name) => args.find((arg) => arg.startsWith('--' + name + '='))?.split('=').slice(1).join('=');
const emit = (row) => { appendFileSync(log, JSON.stringify(row) + '\\n'); console.log(JSON.stringify(row)); };
if (args[0] === 'issue' && args[1] === 'list') {
  console.log(JSON.stringify(rows().filter((row) => row.project === option('project') && row.status === option('status'))));
} else if (args[0] === 'issue' && args[1] === 'create') {
  setTimeout(() => emit({ identifier: option('project') + '-' + (rows().filter((row) => row.project === option('project')).length + 1), project: option('project'),
    status: option('status'), title: option('title'), description: option('description'), properties: Object.fromEntries(args.filter((arg) =>
      arg.startsWith('--set=')).map((arg) => arg.slice(6).split('='))) }), 150);
} else if (args[0] === 'comment' && args[1] === 'add') {
  emit({ issue: args[2], content: option('content') });
} else { console.error('Unsupported: ' + args.join(' ')); process.exitCode = 1; }
`, { mode: 0o755 });
  writeFileSync(wrap, lificWrapper(process.execPath, fake), { mode: 0o755 });
  const report = (source, title, signature, description, project = 'OS') => promisify(execFile)(wrap,
    ['issue', 'report', '--project', project, '--signature', signature, '--title', title, '--description', description,
      '--footprint', 'src/menu.js, test/menu.js', '--json'],
    { env: { BATON_ISSUE: source, BATON_RUN: runMark(source, 1) }, timeout: 5000 });
  return { report, rows: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) };
}

test('simultaneous worker reports about one defect create one issue and attach the other reproduction', async (t) => {
  const { report, rows } = await reportTracker(t);
  const results = await Promise.allSettled([
    report('OS-21', 'Snap menu closes without opening the dialog', 'snap-configure-closes-without-dialog', 'Press Enter.'),
    report('OS-22', 'Настройки привязки не открываются', 'snap-configure-closes-without-dialog', 'Click Configure snap.'),
  ]);
  assert.deepEqual(results.map((result) => result.status === 'fulfilled' ? JSON.parse(result.value.stdout).identifier : result.reason.stderr.trim()),
    ['OS-1', 'OS-1']);
  const [created, comment, extra] = rows();
  assert.equal(extra, undefined);
  assert.equal(created.properties['defect-signature'], 'snap-configure-closes-without-dialog');
  assert.equal(created.properties.footprint, 'src/menu.js, test/menu.js');
  assert.match(created.description, /^Обнаружено при работе над задачей OS-2[12]\.\n\n/);
  const secondReport = created.description.includes('Press Enter.') ? ['OS-22', 'Click Configure snap.'] : ['OS-21', 'Press Enter.'];
  assert.equal(comment.issue, 'OS-1');
  assert.ok(comment.content.includes(secondReport[1]));
  assert.ok(comment.content.includes(runMark(secondReport[0], 1)));
});

test('worker reports reuse an open issue only in the same project and leave other defects and closed issues alone', async (t) => {
  const signature = 'roleclassesmain-filesystem-fields';
  const initial = [
    { identifier: 'OS-1', project: 'OS', status: 'cancelled', properties: { 'defect-signature': signature } },
    { identifier: 'OS-2', project: 'OS', status: 'in_review', properties: { 'defect-signature': signature } },
  ];
  const { report, rows } = await reportTracker(t, initial);
  const followup = JSON.parse((await report('OS-21', 'Filter Files', signature, 'Filter Files now adds a line edit.')).stdout);
  const separate = JSON.parse((await report('OS-22', 'Other RoleClassesMain failure', 'roleclassesmain-role-label', 'Dialog label is missing.')).stdout);
  const other = JSON.parse((await report('LIB-21', 'Filter Files', signature, 'Fails on the library fork.', 'LIB')).stdout);
  assert.deepEqual([followup, separate, other].map(({ identifier, reused }) => [identifier, reused]),
    [['OS-2', true], ['OS-3', false], ['LIB-1', false]]);
  assert.deepEqual(rows().filter((row) => row.issue).map((row) => row.issue), ['OS-2']);
});

test('worker reports surface conflicting exact matches without mutating either issue', async (t) => {
  const signature = 'roleclassesmain-filesystem-fields';
  const initial = ['backlog', 'todo'].map((status, index) => ({ identifier: `OS-${index + 1}`, project: 'OS', status,
    properties: { 'defect-signature': signature } }));
  const { report, rows } = await reportTracker(t, initial);
  await assert.rejects(report('OS-21', 'Filter Files', signature, 'Filter Files now adds a line edit.'), /OS-1, OS-2/);
  assert.deepEqual(rows(), initial);
});

test('inbox hooks deliver each comment once to the main worker in the format its CLI expects', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(`${tmpdir()}/baton-inbox-`), path = `${dir}/worker's inbox.cjs`, inbox = `${dir}/OS-1`;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path, inboxHook(process.execPath), { mode: 0o755 });
  const settings = inboxSettings(path), message = 'New comment on OS-1\nuser: use "Y"\n';
  for (const event of ['PostToolUse', 'Stop']) {
    const command = JSON.parse(settings.claude).hooks[event][0].hooks[0].command;
    assert.ok(settings.codex.includes(`hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(command + ' codex')}}]}]`));
    for (const provider of ['claude', 'codex']) {
      const fire = (extra) => spawnSync('sh', ['-c', provider === 'codex' ? command + ' codex' : command], {
        input: JSON.stringify({ hook_event_name: event, ...extra }), env: { BATON_INBOX: inbox }, encoding: 'utf8' });
      writeFileSync(inbox, message);
      assert.equal(fire({ agent_id: 'subagent' }).status, 0);
      const r = fire();
      if (provider === 'claude') { assert.equal(r.status, 2); assert.equal(r.stderr, message); }
      else {
        assert.equal(r.status, 0);
        assert.deepEqual(JSON.parse(r.stdout), event === 'Stop' ? { decision: 'block', reason: message }
          : { hookSpecificOutput: { hookEventName: event, additionalContext: message } });
      }
      const empty = fire();
      assert.equal(empty.status, 0); assert.equal(empty.stdout + empty.stderr, '');
    }
  }
});

test('agy inbox hooks deliver comments via PreInvocation and Stop for the root conversation only', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(`${tmpdir()}/baton-agy-inbox-`), path = `${dir}/worker's inbox.cjs`, inbox = `${dir}/OS-1`;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path, inboxHook(process.execPath), { mode: 0o755 });
  const agyHooks = JSON.parse(inboxSettings(path).agy)['baton-inbox'], message = 'New comment on OS-1\nuser: use "Y"\n';
  for (const event of ['PreInvocation', 'Stop']) {
    const command = agyHooks[event][0].command;
    const fire = (extra) => spawnSync('sh', ['-c', command], {
      input: JSON.stringify({ hookEventName: event, rootConversationId: 'root-1', conversationId: 'root-1', ...extra }),
      env: { BATON_INBOX: inbox }, encoding: 'utf8',
    });
    writeFileSync(inbox, message);
    const sub = fire({ conversationId: 'sub-1' });
    assert.equal(sub.status, 0); assert.deepEqual(JSON.parse(sub.stdout), {});
    const main = fire();
    assert.equal(main.status, 0);
    assert.deepEqual(JSON.parse(main.stdout), event === 'Stop' ? { decision: 'continue', reason: message }
      : { injectSteps: [{ systemMessage: { systemMessage: message } }] });
    const empty = fire();
    assert.equal(empty.status, 0); assert.deepEqual(JSON.parse(empty.stdout), {});
  }
});

test('wave order: manual board order first, issue number on ties', () => {
  const xs = [{ sequence: 1, sort_order: 0 }, { sequence: 3, sort_order: -2 }, { sequence: 2, sort_order: -2 }, { sequence: 4, sort_order: -1 }];
  assert.deepEqual(xs.sort(byBoard).map((x) => x.sequence), [2, 3, 4, 1]);
});

test('base agents: valid JSON with a name, a description and instructions; one of them is the orchestrator', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const all = readdirSync('agents').map((f) => JSON.parse(readFileSync(`agents/${f}`, 'utf8')));
  for (const a of all) assert.ok(a.name && a.description && a.instructions, a.name);
  assert.deepEqual(team(all).agents.map((a) => a.name), ['worker']);
  assert.ok(team(all).o);
  assert.equal(team(all).advisor.name, 'advisor');
});

test('cleanup kills what still runs in the worktree (cwd inside, or a path into it), in its own session; nothing else', async () => {
  const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const tmp = mkdtempSync(`${(await import('node:os')).tmpdir()}/baton-`), wt = `${tmp}/wt`, out = `${tmp}/out`;
  const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  // setsid -f: a new session, and not our child (no zombie of ours keeps the pid)
  const bg = (cwd, name, ...args) => {
    execFileSync('setsid', ['-f', 'sh', '-c', `echo $$ > ${tmp}/${name}.n && mv ${tmp}/${name}.n ${tmp}/${name}.pid; exec "$@"`, 'sh', ...args], { cwd, stdio: 'ignore' });
    for (let i = 0; i < 100 && !existsSync(`${tmp}/${name}.pid`); i++) nap();
    return +readFileSync(`${tmp}/${name}.pid`, 'utf8');
  };
  const gone = (pid) => {
    for (let i = 0; i < 50; i++, nap()) if (!existsSync(`/proc/${pid}`) || readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] === 'Z') return true;
    return false;
  };
  mkdirSync(wt); mkdirSync(out); writeFileSync(`${wt}/server.js`, 'setInterval(() => {}, 1000)');
  const inCwd = bg(wt, 'a', 'sleep', '60'), byPath = bg(out, 'b', process.execPath, `${wt}/server.js`), stray = bg(out, 'c', 'sleep', '60');
  const stubborn = bg(wt, 'd', process.execPath, '-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'); // SIGKILL after the grace
  try {
    assert.equal(reap(wt, 300), 3);
    for (const pid of [inCwd, byPath, stubborn]) assert.ok(gone(pid), `pid ${pid} still alive`);
    assert.ok(!gone(stray)); // outside the worktree: untouched
    assert.equal(reap(wt, 300), 0);
  } finally { try { process.kill(stray, 'SIGKILL'); } catch {} rmSync(tmp, { recursive: true, force: true }); }
});

test('milestone waits for every todo and active issue across the managed projects', () => {
  const projects = { app: {}, lib: {} };
  const idle = ['backlog', 'in_review', 'done', 'cancelled'].map((status) => meta({ status, project_id: 'app' }));
  idle.push(issue('EXT-1', {}, [], 'external'), meta({ status: 'active', project_id: 'external' }));
  assert.equal(milestoneQueueEmpty(idle, projects), true);
  const pending = [issue('APP-1'), issue('LIB-1', { bb: ['APP-2'] }, [], 'lib'), issue('LIB-2', {}, ['needs-human'], 'lib'),
    meta({ status: 'todo', assignees: [{ username: 'kit' }], project_id: 'lib' }), meta({ status: 'active', project_id: 'lib' })];
  for (const i of pending) {
    assert.equal(milestoneQueueEmpty([...idle, i], projects), false);
    assert.equal(milestoneQueueEmpty([...idle, { ...i, status: 'done' }], projects), true);
  }
});

test('milestone due: queue empty, base moved past the green commit, not tried yet, the last red fixed', () => {
  assert.equal(milestoneDue(true, 'b', 'a', null, false), true);
  assert.equal(milestoneDue(true, 'b', null, null, false), true); // no green commit yet
  assert.equal(milestoneDue(false, 'b', 'a', null, false), false); // something runs or waits
  assert.equal(milestoneDue(true, 'a', 'a', null, false), false); // green already
  assert.equal(milestoneDue(true, 'b', 'a', 'b', false), false); // this commit was tried
  assert.equal(milestoneDue(true, 'c', 'a', 'b', true), false); // an issue the last red filed is still open
  assert.equal(milestoneDue(true, null, 'a', null, false), false); // origin unreadable
  assert.equal(milestoneDue(true, 'b', 'a', null, false, false), false); // only direct pushes since: no baton work
  assert.equal(milestoneDue(true, 'b', 'a', null, false, true), true); // the land queue merged something since
});

test('landed work: a land-queue merge among the subjects since the last milestone', () => {
  assert.equal(landedWork(['Merge change/SPR-697-editor-hlopenal (SPR-697)']), true);
  assert.equal(landedWork(['docs: tech-debt', 'Merge change/X-1-a (X-1)']), true);
  assert.equal(landedWork(['docs: tech-debt — strike TD-22 (SPR-682)']), false); // not a merge subject
  assert.equal(landedWork(["Merge branch 'master' of github.com:a/b"]), false); // a hand merge, no issue key
  assert.equal(landedWork([]), false);
  assert.equal(landedWork(null), true); // range unreadable (no green commit yet, history rewritten): run
});

test('milestone red: stage labels, the bisect verdict, the stage output, the issue', () => {
  const out = '\n== build\ncompile error: boom\nFAIL: build (279 ms)\n\n== lint\nok: lint (5 ms)\n' +
    '-- summary --\nok: lint\nFAIL: build\nFAIL: e2e\nFAIL: build\n\n2 stage(s) failed\n';
  assert.deepEqual(redStages(out, '^FAIL: (\\S+)'), ['build', 'e2e']);
  assert.deepEqual(redStages(out, undefined), []);
  assert.equal(excerpt(out, 'build'), '== build\ncompile error: boom\nFAIL: build (279 ms)');
  assert.equal(excerpt('a\nb', 'nope'), 'a\nb'); // not named: the tail
  const subjects = { '0123abcdef': 'APP-12: Faster parser', '0123abcd00': 'no key' };
  assert.deepEqual(culprit('Bisecting...\n0123abcdef is the first bad commit\ncommit 0123abcdef\n', (s) => subjects[s]),
    { sha: '0123abcdef', subject: 'APP-12: Faster parser', key: 'APP-12' });
  assert.equal(culprit('0123abcd00 is the first bad commit', (s) => subjects[s]).key, null);
  assert.equal(culprit('0123abcd00 is the first bad commit', () => null).subject, ''); // subject unreadable
  assert.equal(culprit('no first bad commit found', () => 'x'), null);
  const p = { base: 'main', milestone: { cmd: 'make milestone', tag: 'milestone-green' } };
  const f = fixIssue(p, '9'.repeat(40), 'build', { sha: '0123abcdef', subject: 'APP-12: x', key: 'APP-12' }, 'compile error: boom', ['m.log', 'b.log']);
  assert.equal(f.title, 'Сбой проверки milestone на этапе «build» начиная с 0123abcdef (APP-12)');
  assert.match(f.description, /Первый коммит со сбоем: 0123abcdef APP-12: x\n- Задача этого коммита: APP-12/);
  assert.match(f.description, /Тег `milestone-green` останется/);
  assert.match(f.description, /compile error: boom[\s\S]*Журналы: m.log, b.log/);
  assert.equal(fixIssue(p, '9'.repeat(40), 'lint', null, '', []).title, 'Сбой проверки milestone на этапе «lint»');
  const unknown = fixIssue(p, '9'.repeat(40), null, null, 'timeout', ['m.log']);
  assert.match(unknown.title, /без указания этапа/);
  assert.match(unknown.description, /Не удалось определить этап сбоя\.[\s\S]*timeout/);
});

test('land queue: in review with the land label, not for a person, board order, capped', () => {
  const r = (key, labels, status = 'in_review') => ({ ...issue(key, {}, labels), status });
  const all = [r('A-1', ['land']), r('A-2', []), r('A-3', ['land', 'needs-human']), r('A-4', ['land'], 'in_progress'), r('A-5', ['land']), r('A-6', ['land'])];
  assert.deepEqual(landable(all).map((i) => i.identifier), ['A-1', 'A-5', 'A-6']);
  assert.deepEqual(landable(all, 2).map((i) => i.identifier), ['A-1', 'A-5']);
  const status = { 'B-1': 'done', 'B-2': 'todo', 'A-1': 'in_review' }, statusOf = (k) => status[k];
  const blocked = [r('A-1', ['land']), { ...r('A-7', ['land']), blockedBy: ['B-1'] }, { ...r('A-8', ['land']), blockedBy: ['B-1', 'B-2'] }, { ...r('A-9', ['land']), blockedBy: ['A-1'] }];
  assert.deepEqual(landable(blocked, Infinity, statusOf).map((i) => i.identifier), ['A-1', 'A-7']); // A-9 lands after A-1, not with it
});

test('land order promotes marked issues then defects that block open work, while preserving gates and board ties', () => {
  const r = (key, labels = [], signature = '') => ({ ...issue(key, {}, ['land', ...labels]), status: 'in_review',
    properties: { 'defect-signature': signature } });
  const mine = [r('A'), r('B', [], 'bug-b'), r('C', [], 'bug-c'), r('D', ['land-first']), r('E', ['land-first']),
    r('F', ['land-first', 'needs-human']), r('G', ['land-first']), { ...r('H', ['land-first']), blockedBy: ['B', 'done'] },
    r('I'), r('J', [], 'bug-j'), issue('todo')];
  const all = [...mine, issue('other', { bb: ['A', 'J'] }, [], 'other')];
  const queue = landQueue(mine, all, (k) => k === 'done' ? 'done' : 'in_review', (k) => k === 'G', [{ key: 'I' }]);
  const ready = queue.filter((x) => !x.wait);
  assert.deepEqual(ready.map((x) => x.key), ['D', 'E', 'B', 'J', 'A', 'C']);
  assert.deepEqual(ready.map((x) => x.priority), ['land-first', 'land-first', 'unblocks', 'unblocks', '', '']);
  assert.deepEqual(queue.filter((x) => x.wait).map((x) => x.wait), ['needs-human', 'worker', 'B']);
  assert.equal(mine[0].identifier, 'A');
});

test('land checks every ready branch past the batch limit and excludes the batch already running', () => {
  const mine = Array.from({ length: 9 }, (_, n) => ({ ...issue(String(n), {}, ['land']), status: 'in_review' }));
  const batch = mine.slice(0, 2).map((i) => ({ key: i.identifier }));
  const queue = landQueue(mine, mine, () => 'done', () => false, batch);
  const ready = queue.map(({ key }) => ({ key, tip: key }));
  assert.equal(ready.length, 7);
  assert.deepEqual(landMergePreflight('base', ['first', 'both'], ready, (head, tip) =>
    tip === '8' ? { conflict: 'path' } : { head: head + tip }), [{ key: '8', conflict: 'path' }]);
});

test('land base monitoring retries a failed fetch early and invalidates a gate only on a confirmed move', () => {
  assert.deepEqual([0, 1, 2, 3].map((n) => landRefresh(100, n)), [60100, 10100, 60100, 60100]);
  const tips = ['old', 'first', 'all'];
  assert.equal(landBaseChanged([], 'new'), false);
  assert.equal(landBaseChanged(tips, null), false);
  assert.equal(landBaseChanged(tips, 'old'), false);
  assert.equal(landBaseChanged(tips, 'new'), true);
  assert.equal(landBaseChanged(tips, 'first'), true);
});

test('land only stops a verified stale gate and never blames a branch after a rejected push', () => {
  assert.equal(staleGateAction(true, '/land', '/land'), 'stop');
  assert.equal(staleGateAction(true, '/land', '/another'), 'wait');
  assert.equal(staleGateAction(true, null, null), 'wait');
  assert.equal(staleGateAction(false, '/land', null), 'rebuild');
  const l = { batch: [{ key: 'A' }, { key: 'B' }], r: 2 };
  assert.equal(redBranch(l, false).key, 'B');
  assert.equal(redBranch(l, true), null);
  assert.equal(redBranch({ ...l, r: 3 }, false), null);
});

test('land status distinguishes the active prefix, its elapsed time, pending branches and stale work', () => {
  const l = { pid: 1, started: 1000, batch: [{ key: 'A' }, { key: 'B' }], k: 1, stages: ['build'], tips: ['base'],
    queue: [{ key: 'C', priority: 'land-first' }, { key: 'D', wait: 'A' }, { key: 'E' }],
    preview: { state: 'checked', conflicts: ['C'], missing: ['E'] } };
  const view = landStatus('APP', l, 42000, '▶ stage 1\n✓ stage 1\n▶ stage 2\nmore output');
  for (const match of [/bisect A on base · 41s/, /outside probe  B/, /probe stages  build/, /last reported  ▶ stage 2/,
    /C  ready · land-first · merge conflict/, /D  waiting for A/, /E  ready · missing branch/]) assert.match(view, match);
  assert.match(landStatus('APP', { ...l, stale: 'new' }, 42000), /base moved to new/);
  assert.match(landStatus('APP', { ...l, retryAt: 9 }, 42000), /waiting to verify/);
  assert.match(landStatus('APP', { queue: [] }, 0), /idle/);
  assert.match(landStatus('APP', { seen: {} }, 0), /snapshot unavailable/);
});

test('land queue: a branch is not taken while the run that handed it over is still going (its Stop hooks may still commit)', () => {
  const r = (key) => ({ ...issue(key, {}, ['land']), status: 'in_review' });
  const running = (k) => k === 'A-1';
  assert.deepEqual(landable([r('A-1'), r('A-2')], Infinity, () => 'done', running).map((i) => i.identifier), ['A-2']);
  assert.deepEqual(landable([r('A-1'), r('A-2')], Infinity, () => 'done', () => false).map((i) => i.identifier), ['A-1', 'A-2']);
});

test('land queue: commits a run made after its branch landed reopen the issue instead of being dropped with the worktree', () => {
  assert.equal(lateWork(undefined, 3, 'main', 'feat/x'), null); // not landed by the queue (direct push, a PR): not baton's to judge
  assert.equal(lateWork('abc123', 0, 'main', 'feat/x'), null); // nothing after the landed tip: the worktree can go
  assert.equal(lateWork('abc123', null, 'main', 'feat/x'), null); // no worktree to look at
  const c = lateWork('abc123def0', 2, 'main', 'feat/x');
  assert.match(c, /^Bridge: /);
  assert.match(c, /2 commits after `abc123def0`/);
  assert.match(c, /`feat\/x`/);
  assert.match(c, /origin\/main/);
  assert.match(c, /`in_review` with the label `land`/);
  assert.match(lateWork('abc123def0', 1, 'main', 'feat/x'), /1 commit after/);
});

test('land queue: a batch waits up to holdSec for the issues in work, not when nothing else runs or max are ready', () => {
  assert.equal(landDue(0, 0, false, 300), false); // nothing ready
  assert.equal(landDue(1, 0, false, 300), true); // nobody else could join: no wait
  assert.equal(landDue(1, 60, true, 300), false); // others in work: hold
  assert.equal(landDue(1, 300, true, 300), true); // held long enough
  assert.equal(landDue(5, 0, true, 300, 5), true); // a full batch does not wait
  assert.equal(landDue(1, 0, true), true); // no holdSec: as before
});

test('land queue: a branch that conflicts only with the branches before it in the batch waits for the next batch', () => {
  assert.equal(landDefer(true, 2), true); // merges onto the base alone: the next batch, after those land
  assert.equal(landDefer(false, 2), false); // conflicts with the base itself: back to its agent now
  assert.equal(landDefer(false, 0), false); // first in the batch: the base is all it conflicts with
});

test('land merge preflight follows board order and distinguishes a base conflict from a conflict with earlier branches', () => {
  const ready = ['A', 'B', 'C', 'D'].map((key) => ({ key, tip: key.toLowerCase() }));
  const calls = [];
  const merge = (head, tip) => {
    const change = `${head}+${tip}`;
    calls.push(change);
    return ['base+a+b', 'base+a+c', 'base+c'].includes(change) ? { conflict: 'file.hx' } : { head: change };
  };
  assert.deepEqual(landMergePreflight('base', [], ready, merge), [{ key: 'B' }, { key: 'C', conflict: 'file.hx' }]);
  assert.deepEqual(calls, ['base+a', 'base+a+b', 'base+b', 'base+a+c', 'base+c', 'base+a+d']);
});

test('land merge preflight waits if any possible prefix of the running batch could resolve a base conflict', () => {
  const ready = [{ key: 'A', tip: 'a' }];
  const merge = (head, tip) => head === 'first' ? { head: `${head}+${tip}` } : { conflict: 'file.hx' };
  assert.deepEqual(landMergePreflight('base', ['first', 'whole'], ready, merge), [{ key: 'A' }]);
  assert.deepEqual(landMergePreflight('base', ['whole'], ready, merge), [{ key: 'A', conflict: 'file.hx' }]);
  assert.deepEqual(landMergePreflight('base', ['first'], [{ key: 'A' }], () => assert.fail('branch has no tip')), []);
});

test('land queue: the batch is gated once when green; when red, its prefixes are bisected to the branch that turns it red', () => {
  // Simulate a batch of n branches where branch `bad` (1-based, 0 = none) turns the gate red; count the gate runs.
  const settle = (n, bad) => {
    let s = { g: 0, r: n + 1, k: n }, runs = 0;
    while (s.k != null) runs++, s = probe(s, !bad || s.k < bad);
    return { lands: s.g, back: s.r <= n ? s.r : null, runs };
  };
  assert.deepEqual(settle(4, 0), { lands: 4, back: null, runs: 1 }); // one gate for four branches
  assert.deepEqual(settle(1, 1), { lands: 0, back: 1, runs: 1 });
  assert.deepEqual(settle(4, 1), { lands: 0, back: 1, runs: 3 });
  assert.deepEqual(settle(4, 3), { lands: 2, back: 3, runs: 3 }); // A-1, A-2 land; A-4 waits for the next batch
  assert.deepEqual(settle(5, 5), { lands: 4, back: 5, runs: 4 });
  for (let n = 1; n <= 8; n++) for (let bad = 1; bad <= n; bad++) {
    const x = settle(n, bad);
    assert.equal(x.back, bad); assert.equal(x.lands, bad - 1);
    assert.ok(x.runs <= 1 + Math.ceil(Math.log2(n)));
  }
});

test('land queue: a red batch is bisected on its red stages only, when bisect and failed are set', () => {
  const land = { cmd: 'gate', bisect: 'echo "[$BATON_STAGE]"', failed: '^\\s*✗ FAIL\\s+(.+)$' };
  const out = '  ✓ pass  a\n  ✗ FAIL  render — it\'s (web)\n  ✗ FAIL  b\n  ✗ FAIL  b\n';
  assert.deepEqual(landStages(land, out), ["render — it's (web)", 'b']); // each once, in order
  assert.deepEqual(landStages({ ...land, bisect: undefined }, out), []); // no bisect: the full gate as before
  assert.deepEqual(landStages({ ...land, failed: undefined }, out), []);
  assert.deepEqual(landStages(land, 'timeout\n'), []); // a red run that names no stage: the full gate
  assert.equal(landCmd(land, []), 'gate');
  assert.equal(landCmd({ cmd: 'gate' }, ['b']), 'gate');
  // One run of bisect per stage, BATON_STAGE set and quoted for sh; a red one stops the probe.
  assert.equal(execFileSync('sh', ['-c', landCmd(land, landStages(land, out))], { encoding: 'utf8' }), "[render — it's (web)]\n[b]\n");
  assert.throws(() => execFileSync('sh', ['-c', landCmd({ ...land, bisect: 'echo "$BATON_STAGE"; false' }, ['x', 'y'])], { stdio: 'pipe' }),
    (e) => e.stdout.toString() === 'x\n');
});

test('land preflight runs first and a preflight failure requires full validation of a green prefix', () => {
  const land = {
    preflight: 'echo preflight; if [ "$BUDGET" != green ]; then echo "FAIL: bytes"; exit 1; fi',
    cmd: 'echo full; if [ "$RENDER" != green ]; then echo "FAIL: render"; exit 1; fi',
    bisect: 'echo "$BATON_STAGE"', failed: '^FAIL: (.+)$',
  };
  const run = (budget, render, stages) => execFileSync('sh', ['-c', landCmd(land, stages)], {
    encoding: 'utf8', env: { ...process.env, BUDGET: budget, RENDER: render },
  });
  assert.throws(() => run('red', 'green'), (e) => {
    assert.match(e.stdout, /^baton: starting land preflight\npreflight\nFAIL: bytes\n$/);
    assert.deepEqual(landStages(land, e.stdout), []);
    assert.deepEqual(landStages({ ...land, preflight: undefined }, e.stdout), []);
    return true;
  });
  assert.throws(() => run('green', 'red', []), (e) => {
    assert.match(e.stdout, /\npreflight\nbaton: land preflight passed\nfull\nFAIL: render\n$/);
    assert.deepEqual(landStages(land, e.stdout), ['render']);
    return true;
  });
  assert.deepEqual(landStages(land, 'FAIL: render\n'), ['render']); // batch started before enabling the preflight
  assert.match(run('green', 'green'), /\npreflight\nbaton: land preflight passed\nfull\n$/);
  assert.match(run('green', 'red', ['render']), /\npreflight\nbaton: land preflight passed\nrender\n$/);
  assert.throws(() => run('red', 'red', ['render']), (e) => /^baton: starting land preflight\npreflight\nFAIL: bytes\n$/.test(e.stdout));
});

test('land queue: a bounced issue is told why, how to hand it over again, and the gate output', () => {
  const c = bounced('master', 'the gate is red', 'FAIL: x');
  assert.match(c, /^Bridge: not landed: the gate is red\./);
  assert.match(c, /`origin\/master`/); assert.match(c, /`in_review` with the label `land`/);
  assert.match(c, /```\nFAIL: x\n```/);
  assert.doesNotMatch(bounced('master', 'no branch'), /```/);
});

test('a one-shot model call has no tools and no MCP servers, so its single turn is the answer', () => {
  const a = oneShot('haiku');
  assert.deepEqual(a.slice(0, 5), ['-p', '--model', 'haiku', '--max-turns', '1']);
  assert.equal(a[a.indexOf('--tools') + 1], '');
  assert.ok(a.includes('--strict-mcp-config'));
});

test('unseen projects: a configured project the tracker does not list for baton is reported, extra listed ones are not', () => {
  assert.deepEqual(unseen({ app: {}, fork: {} }, ['app', 'other']), ['fork']);
  assert.deepEqual(unseen({ app: {} }, ['app']), []);
});

test("own branch: the worktree's checked-out branch, unless it is detached or the base", () => {
  assert.equal(ownBranch('refs/heads/change/X-1-foo\n', 'master'), 'change/X-1-foo');
  assert.equal(ownBranch('refs/heads/master', 'master'), null);
  assert.equal(ownBranch(null, 'master'), null);
  assert.equal(ownBranch('', 'master'), null);
});
