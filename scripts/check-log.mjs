import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, constants as fs, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const previewBytes = 4096;
const maxQueueBytes = 1024 * 1024;

export function checkPreview(output, clipped, success) {
  const text = stripVTControlCharacters(output.toString('utf8')).replace(/\r\n?/g, '\n').trimEnd();
  if (!text) return '';
  const lines = text.split('\n').slice(success ? -6 : -24).join('\n');
  const preview = lines.slice(success ? -1000 : -3000);
  return `${clipped || preview.length < text.length ? '… earlier output in log\n' : ''}${preview}`;
}

// tools/check announces its queue before the first stage. A wait line can survive in
// the tail long after a stage started, so require the whole queue section to be waits.
export function slotTimeout(status, output) {
  if (status !== 124) return false;
  const lines = stripVTControlCharacters(output).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const at = lines.findIndex((s) => s.startsWith('test slots: '));
  return at >= 0 && at + 1 < lines.length &&
    !lines.slice(0, at).some((s, i) => /^(FAIL:|✖|not ok\b)/.test(s) || (s.startsWith('▶') && !lines[i + 1].startsWith('⊘ skipped'))) &&
    lines.slice(at + 1).every((s) => /^waiting for test slots: \d+\/\d+ free, need [1-9]\d*\b/.test(s));
}

// A batch of parallel checks can exceed the worker checkpoint's text limit.
export function readCheckRecords(path) {
  const fd = openSync(path, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= maxQueueBytes ? readFileSync(fd, 'utf8') : '';
  } finally { closeSync(fd); }
}

function recordCheck(command, args, memory, status, elapsed, fd, size, file) {
  const { BATON_CHECK_FILE: path, BATON_RUN: run } = process.env;
  if (!path || !run || command !== 'timeout' || !/^(\.\/)?tools\/check$/.test(args[1])) return;
  const duration = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(args[0]);
  if (!duration) return;
  const seconds = Number(duration[1]) * ({ m: 60, h: 3600, d: 86400 }[duration[2]] ?? 1);
  let log = null;
  if (status === 124 && seconds > 0 && elapsed >= seconds * 1000 && size <= maxQueueBytes) {
    const buf = Buffer.alloc(size);
    if (readSync(fd, buf, 0, size, 0) === size && slotTimeout(status, buf.toString('utf8'))) log = file;
  }
  // Parallel checks share one run. A later result for the same check supersedes a wait.
  if (!log && !existsSync(path)) return;
  const event = { run, args: args.slice(2), memory, seconds, log };
  appendFileSync(path, JSON.stringify(event) + '\n', { mode: 0o600, flag: fs.O_APPEND | fs.O_CREAT | fs.O_WRONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK });
  if (log) console.log('baton-check: test slot retry recorded');
  return !!log;
}

function recordTime(phase, start, end) {
  const file = process.env.BATON_CHECK_FILE;
  if (!file || end <= start) return;
  try {
    appendFileSync(`${file}.timing`, JSON.stringify({ phase, start, end }) + '\n',
      { mode: 0o600, flag: fs.O_APPEND | fs.O_CREAT | fs.O_WRONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK });
  } catch { console.warn('baton-check: could not record timing'); }
}

export function parseMeminfo(text = '') {
  const fields = Object.fromEntries([...text.matchAll(/^(MemTotal|MemAvailable|SwapTotal|SwapFree):[ \t]+(\d+)[ \t]+kB$/gm)]
    .map(([, name, value]) => [name, Number(value)]));
  const { MemTotal: ramKiB, MemAvailable: availableKiB, SwapTotal: swapKiB, SwapFree: freeSwapKiB } = fields;
  if (![ramKiB, availableKiB, swapKiB, freeSwapKiB].every(Number.isSafeInteger) ||
      ramKiB === 0 || availableKiB > ramKiB || freeSwapKiB > swapKiB) return null;
  return { ramKiB, availableKiB, swapKiB, freeSwapKiB };
}

export function memoryStep(sample, { minRamPct = 10, highSwapMinRamPct = 20, highSwapUsedPct = 90 } = {}, waiting = false) {
  if (!sample) return { waiting, reason: 'memory metrics unavailable' };
  const { ramKiB, availableKiB, swapKiB, freeSwapKiB } = sample;
  if (availableKiB * 100 < ramKiB * minRamPct) return { waiting: true, reason: 'low available RAM' };
  if (swapKiB && (swapKiB - freeSwapKiB) * 100 >= swapKiB * highSwapUsedPct && availableKiB * 100 < ramKiB * highSwapMinRamPct)
    return { waiting: true, reason: 'low available RAM and high swap usage' };
  return { waiting: false, reason: null };
}

function readMemory() {
  try { return parseMeminfo(readFileSync('/proc/meminfo', 'utf8')); }
  catch { return null; }
}

async function waitForMemory(config, report) {
  let state = { waiting: false, reason: null };
  for (;;) {
    const sample = readMemory(), next = memoryStep(sample, config, state.waiting);
    if (next.reason !== state.reason) {
      const usage = sample ? [
        `RAM ${(100 * sample.availableKiB / sample.ramKiB).toFixed(1)}% available`,
        sample.swapKiB ? `swap ${(100 * (sample.swapKiB - sample.freeSwapKiB) / sample.swapKiB).toFixed(1)}% used` : 'swap disabled',
      ] : [];
      const action = next.waiting ? 'waiting for memory' : 'starting command';
      report(`baton-check: ${[action, next.reason, ...usage].filter(Boolean).join(' | ')}`);
    }
    if (!next.waiting) return state.waiting;
    state = next;
    await setTimeout(5000);
  }
}

async function runCheck(argv) {
  const review = argv[0] === '--review';
  if (review) argv = argv.slice(1);
  const wait = argv[0] === '--wait-memory';
  const [command, ...args] = wait ? argv.slice(1) : argv;
  if (!command || command === '--help') {
    console.log('Usage: baton-check [--review] [--wait-memory] <command> [args...]');
    return command ? 0 : 2;
  }
  const before = Date.now();
  if (wait && await waitForMemory(JSON.parse(process.env.BATON_MEMORY_CONFIG ?? '{}'), review ? console.error : console.log))
    recordTime('wait', before, Date.now());
  const file = review ? null : join(mkdtempSync(join(tmpdir(), 'baton-check-')), 'output.log');
  const fd = review ? null : openSync(file, 'wx+', 0o600);
  if (!review) console.log(`Log: ${file}`);
  try {
    let launchError;
    const start = performance.now(), from = Date.now();
    const child = spawn(command, args, { stdio: review ? 'inherit' : ['inherit', fd, fd], env: { ...process.env, BATON_CHECK_FILE: undefined } });
    const [code, signal] = await new Promise((resolve) => {
      child.on('error', (error) => { launchError = error; });
      child.on('close', (...result) => resolve(result));
    });
    if (launchError) console.error(`baton-check: ${launchError.message}`);
    const status = launchError ? (launchError.code === 'ENOENT' ? 127 : 126) : (code ?? 128 + constants.signals[signal]);
    const end = Date.now();
    if (review) { recordTime('review', from, end); return status; }
    const size = fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size, previewBytes));
    const count = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const preview = checkPreview(buffer.subarray(0, count), size > buffer.length, status === 0);
    console.log(`Exit status: ${status}${signal ? ` (${signal})` : ''}`);
    if (preview) console.log(preview);
    let queued;
    try { queued = recordCheck(command, args, wait, status, performance.now() - start, fd, size, file); }
    catch (e) { console.error(`baton-check: could not record check: ${e.message}`); }
    recordTime(queued ? 'wait' : 'tests', from, end);
    return status;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await runCheck(process.argv.slice(2));
