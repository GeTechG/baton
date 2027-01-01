import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { timingRecord, timingRows } from './timing.mjs';
import { jsonLines } from './usage.mjs';

const span = (phase, start, end) => ({ phase, start, end });
test('timing retains only bounded worker metadata and discards malformed records', () => {
  const valid = timingRecord('APP-1', span('worker', 10, 50), 50, [
    { ...span('review', 1, 21), command: 'secret', issue: 'OTHER-1' },
    span('tests', 22, 99), span('land', 20, 40), span('wait', 51, 52), span('tests', -1, 20),
    span('review', '30', 40), null,
  ]);
  assert.deepEqual(valid, { issue: 'APP-1', phase: 'worker', start: 10, end: 50,
    steps: [span('review', 10, 21), span('tests', 22, 50)] });
  assert.deepEqual(timingRows([null, {}, { ...valid, issue: 'bad\n' }, { ...valid, end: 8 }]), []);
});

test('overlapping checks, restarts and idle periods count once per issue', () => {
  const run = { issue: 'APP-1', ...span('worker', 0, 100),
    steps: [span('tests', 20, 50), span('review', 40, 60), span('wait', 10, 30), span('tests', 25, 45)] };
  const rows = timingRows([run, run, { issue: 'APP-2', ...span('worker', 0, 3) },
    { issue: 'APP-1', ...span('advisor', 100, 120) }, { issue: 'APP-1', ...span('idle', 120, 130) },
    { issue: 'APP-1', ...span('land', 130, 180) }, { issue: 'APP-1', ...span('worker', 200, 201) }]);
  assert.deepEqual(rows[0], { issue: 'APP-1', implementationEstimate: 51, review: 20, tests: 20, wait: 10,
    advisor: 20, idle: 10, land: 50, total: 181 });
  assert.equal(rows[1].total, 3);
});

test('baton-check review mode preserves streams, arguments and status, and timing is best effort', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-timing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'checks');
  const run = (flags, path = file) => spawnSync(process.execPath, ['scripts/check-log.mjs', ...flags, process.execPath, '-e',
    "process.stdout.write(require('fs').readFileSync(0)); console.error(process.argv[1]); process.exitCode = 7", 'private argument'],
  { env: { ...process.env, BATON_CHECK_FILE: path, TMPDIR: dir }, encoding: 'utf8', input: 'private input' });
  const result = run(['--review']);
  assert.equal(result.status, 7);
  assert.equal(result.stdout, 'private input');
  assert.equal(result.stderr, 'private argument\n');
  assert.equal(run([]).status, 7);
  const log = readFileSync(file + '.timing', 'utf8');
  assert.deepEqual(jsonLines(log).map((s) => s.phase), ['review', 'tests']);
  assert.doesNotMatch(log, /private/);
  assert.equal(statSync(file + '.timing').mode & 0o077, 0);
  assert.equal(run(['--review'], join(dir, 'missing/checks')).status, 7);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ stateDir: dir }));
  writeFileSync(join(dir, 'issue-timing.jsonl'), JSON.stringify({ issue: 'APP-1', ...span('idle', 0, 1500) }) + '\n{"partial"');
  const report = spawnSync(process.execPath, ['timing.mjs', 'APP-1'], { encoding: 'utf8',
    env: { ...process.env, BATON_CONFIG: join(dir, 'config.json') } });
  assert.equal(report.status, 0);
  assert.match(report.stdout, /APP-1.*1\.5/);
});
