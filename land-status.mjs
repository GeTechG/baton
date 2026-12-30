// Read-only snapshot from the scheduler. No tracker credentials or network access needed.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function landStatus(key, l, now, output = '') {
  const lines = [key], batch = l.pid ? l.batch : [], preview = l.preview;
  if (batch.length) {
    const bisect = l.k < batch.length;
    const elapsed = l.started ? ` · ${Math.max(0, Math.floor((now - l.started) / 1000))}s` : '';
    lines.push(`  ${bisect ? 'bisect' : 'gate'} ${batch.slice(0, l.k).map((b) => b.key).join(', ')} on ${l.tips[0].slice(0, 10)}${elapsed}`);
    if (bisect) lines.push(`  in batch, outside probe  ${batch.slice(l.k).map((b) => b.key).join(', ')}`);
    if (l.stale) lines.push(`  base moved to ${l.stale.slice(0, 10)}, rebuilding`);
    else if (l.retryAt) lines.push('  waiting to verify remote base');
    else if (bisect && l.stages?.length) lines.push(`  probe stages  ${l.stages.join(', ')}`);
    const last = output.split('\n').findLast((line) => /^\s*[▶✓✗] /.test(line));
    if (last) lines.push(`  last reported  ${last.trim().slice(0, 180)}`);
    if (l.log) lines.push(`  log  ${l.log}`);
  }
  if (preview) lines.push(`  merge preflight  ${preview.state}`);
  if (!l.queue) lines.push('  queue snapshot unavailable');
  for (const { key, priority, wait } of l.queue ?? []) {
    const warning = preview?.conflicts?.includes(key) ? 'merge conflict' : preview?.missing?.includes(key) ? 'missing branch' : '';
    lines.push(`  ${key}  ${[wait ? 'waiting for ' + wait : 'ready', priority, warning].filter(Boolean).join(' · ')}`);
  }
  if (lines.length === 1) lines.push('  idle');
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = dirname(process.argv[1]), config = process.env.BATON_CONFIG ?? resolve(root, 'config.json');
  const cfg = existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')) : {};
  const file = resolve(root, cfg.stateDir ?? 'state', 'lands.json');
  if (!existsSync(file)) console.log('No land queue state yet.');
  else {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    console.log('Snapshot', statSync(file).mtime.toISOString());
    for (const [key, l] of Object.entries(state)) {
      let output = '';
      if (l.pid && l.log && existsSync(l.log)) output = readFileSync(l.log, 'utf8');
      console.log(landStatus(key, l, Date.now(), output));
    }
  }
}
