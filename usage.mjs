import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const weekMs = 7 * 24 * 60 * 60_000;
const tokenFields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
export function jsonLines(text) {
  return text.split('\n').flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

export function codexUsage(output) {
  const lines = output.split('\n').filter((line) => line.includes('"turn.completed"') || line.includes('"turn.failed"'));
  const events = jsonLines(lines.join('\n')).filter((e) => ['turn.completed', 'turn.failed'].includes(e?.type));
  const reported = events.map((e) => e.usage).filter((u) => tokenFields.some((k) => Number.isSafeInteger(u?.[k]) && u[k] >= 0));
  return { status: events.at(-1)?.type === 'turn.completed' ? 'completed' : 'incomplete', tokens: reported.length ? sumTokens(reported) : null };
}

function sumTokens(values) {
  return Object.fromEntries(tokenFields.map((key) => [key, values.reduce((sum, v) => sum + (Number.isSafeInteger(v[key]) && v[key] >= 0 ? v[key] : 0), 0)]));
}

export function weeklyQuota(result) {
  const bucket = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (bucket?.limitId && bucket.limitId !== 'codex') return null;
  const w = [bucket?.primary, bucket?.secondary].find((x) => x?.windowDurationMins === weekMs / 60_000);
  if (!Number.isFinite(w?.usedPercent) || w.usedPercent < 0 || !Number.isSafeInteger(w.resetsAt) || w.resetsAt <= 0) return null;
  const reset = new Date(w.resetsAt * 1000);
  if (!Number.isFinite(reset.getTime())) return null;
  return { usedPercent: w.usedPercent, resetsAt: reset.toISOString() };
}

export function readCodexQuota(cwd, env, timeoutMs = 8_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server', '--listen', 'stdio://'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout });
    let done = false;
    const finish = (error, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.kill();
      if (error) reject(error); else resolve(result);
    };
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const timer = setTimeout(() => finish(new Error('Codex quota request timed out')), timeoutMs);
    child.on('error', () => finish(new Error('Could not start Codex app-server')));
    child.stdin.on('error', () => finish(new Error('Codex app-server closed its input')));
    child.on('close', () => finish(new Error('Codex app-server closed before returning quota')));
    lines.on('line', (line) => {
      const event = jsonLines(line)[0];
      if (event?.id === 1 && !event.error) {
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else if (event?.id === 2 || (event?.id === 1 && event.error)) {
        if (event.error) finish(new Error('Codex app-server could not read the account quota'));
        else finish(null, weeklyQuota(event.result));
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'baton_usage', version: '1.0' } } });
  });
}

export const appendUsage = (file, kind, fields, at = new Date().toISOString()) => appendFileSync(file, `${JSON.stringify({ at, kind, ...fields })}\n`);

export function usageSummary(events, now = Date.now()) {
  const dated = events.filter((e) => Date.parse(e?.at) <= now).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const snapshots = dated.filter((e) => e.kind === 'weekly' && Date.parse(e.resetsAt) > Date.parse(e.at) && Number.isFinite(e.usedPercent));
  const latest = snapshots.at(-1);
  const end = latest ? Date.parse(latest.resetsAt) : now + 1;
  const earliest = snapshots.find((e) => Math.abs(Date.parse(e.resetsAt) - end) < 60_000);
  const from = end - weekMs;
  const seen = new Set(), groups = new Map();
  for (const e of dated) {
    const at = Date.parse(e.at);
    if (e.kind !== 'call' || at < from || at >= end || !e.id || seen.has(e.id)) continue;
    seen.add(e.id);
    const key = JSON.stringify([e.role, e.model, e.effort]);
    if (!groups.has(key)) groups.set(key, { role: e.role, model: e.model, effort: e.effort, calls: 0, incomplete: 0, unreported: 0, tokens: [] });
    const row = groups.get(key);
    row.calls++;
    if (e.status !== 'completed') row.incomplete++;
    if (e.tokens) row.tokens.push(e.tokens); else row.unreported++;
  }
  return { latest, earliest, from: new Date(from).toISOString(), end: new Date(Math.min(end, now)).toISOString(),
    roles: [...groups.values()].map((r) => ({ ...r, tokens: r.tokens.length ? sumTokens(r.tokens) : null })) };
}

function printSummary(file) {
  if (!existsSync(file)) { console.log('No Codex usage has been recorded yet.'); return; }
  const { latest, earliest, from, end, roles } = usageSummary(jsonLines(readFileSync(file, 'utf8')));
  console.log(`Codex usage from ${from} to ${end}`);
  if (latest) console.log(`Account: ${latest.usedPercent}% at ${latest.at}; reset ${latest.resetsAt}`);
  if (earliest && earliest !== latest) console.log(`Account change since ${earliest.at}: ${+(latest.usedPercent - earliest.usedPercent).toFixed(2)} percentage points`);
  if (!latest) console.log('No weekly quota snapshots. Showing calls from the last seven days.');
  console.table(roles.map(({ tokens, ...row }) => ({ ...row,
    uncachedInput: tokens ? Math.max(0, tokens.input_tokens - tokens.cached_input_tokens) : null,
    cachedInput: tokens?.cached_input_tokens ?? null, output: tokens?.output_tokens ?? null, reasoning: tokens?.reasoning_output_tokens ?? null,
  })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--sample' && process.argv[3]) {
    try {
      const quota = await readCodexQuota(process.cwd(), process.env);
      if (quota) appendUsage(process.argv[3], 'weekly', quota);
    } catch (e) { console.warn(`Codex usage: ${e.message}`); process.exitCode = 1; }
  } else {
    const root = dirname(fileURLToPath(import.meta.url)), file = process.env.BATON_CONFIG ?? resolve(root, 'config.json');
    const cfg = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    printSummary(resolve(root, cfg.stateDir ?? 'state', 'codex-usage.jsonl'));
  }
}
