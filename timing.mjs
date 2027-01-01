import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsonLines } from './usage.mjs';

const commands = ['review', 'tests', 'wait'];
const phases = ['worker', 'advisor', 'land', 'idle'];
const valid = (t) => Number.isSafeInteger(t) && t >= 0;

// The run's private file comes from the worker. Keep only known phases and clip them to the observed run.
export function timingRecord(issue, interval, end, steps = []) {
  if (typeof issue !== 'string' || !/^[A-Z][A-Z0-9]*-\d+$/i.test(issue) || !phases.includes(interval?.phase)
    || !valid(interval.start) || !valid(end) || interval.start >= end) return null;
  const { phase, start } = interval;
  const record = { issue, phase, start, end };
  if (phase === 'worker' && Array.isArray(steps)) record.steps = steps.flatMap((step) => {
    if (!commands.includes(step?.phase) || !valid(step.start) || !valid(step.end)) return [];
    const from = Math.max(start, step.start), to = Math.min(end, step.end);
    return from < to ? [{ phase: step.phase, start: from, end: to }] : [];
  });
  return record;
}

// Count wall time once even when checks run together or a restart repeats an observation.
export function timingRows(records) {
  const events = new Map(), priority = [...commands, ...phases];
  for (const entry of records) {
    const r = timingRecord(entry?.issue, entry, entry?.end, entry?.steps);
    if (!r) continue;
    if (!events.has(r.issue)) events.set(r.issue, []);
    const points = events.get(r.issue);
    for (const span of [r, ...(r.steps ?? [])]) {
      points.push([span.start, span.phase, 1], [span.end, span.phase, -1]);
    }
  }
  return Array.from(events, ([issue, points]) => {
    const active = new Map(), totals = Object.fromEntries(priority.map((name) => [name, 0]));
    let previous = 0;
    for (const [at, phase, delta] of points.sort((a, b) => a[0] - b[0])) {
      const current = priority.find((name) => active.get(name));
      if (current) totals[current] += at - previous;
      active.set(phase, (active.get(phase) ?? 0) + delta);
      previous = at;
    }
    const { worker: implementationEstimate, ...rest } = totals;
    return { issue, implementationEstimate, ...rest, total: Object.values(totals).reduce((a, b) => a + b, 0) };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = dirname(fileURLToPath(import.meta.url)), config = process.env.BATON_CONFIG ?? resolve(root, 'config.json');
  const cfg = existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')) : {};
  const file = resolve(root, cfg.stateDir ?? 'state', 'issue-timing.jsonl');
  const rows = timingRows(existsSync(file) ? jsonLines(readFileSync(file, 'utf8')) : [])
    .filter((r) => !process.argv[2] || r.issue === process.argv[2]);
  if (!rows.length) console.log('No completed issue timing intervals recorded.');
  else {
    console.log('Completed intervals in seconds. Unwrapped work is included in implementationEstimate. Land includes gate time.');
    console.table(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === 'issue' ? v : v / 1000]))));
  }
}
