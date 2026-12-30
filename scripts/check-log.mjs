import { spawn } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const previewBytes = 4096;

export function checkPreview(output, clipped, success) {
  const text = stripVTControlCharacters(output.toString('utf8')).replace(/\r\n?/g, '\n').trimEnd();
  if (!text) return '';
  const lines = text.split('\n').slice(success ? -6 : -24).join('\n');
  const preview = lines.slice(success ? -1000 : -3000);
  return `${clipped || preview.length < text.length ? '… earlier output in log\n' : ''}${preview}`;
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

async function waitForMemory(config) {
  let state = { waiting: false, reason: null };
  for (;;) {
    const sample = readMemory(), next = memoryStep(sample, config, state.waiting);
    if (next.reason !== state.reason) {
      const usage = sample ? [
        `RAM ${(100 * sample.availableKiB / sample.ramKiB).toFixed(1)}% available`,
        sample.swapKiB ? `swap ${(100 * (sample.swapKiB - sample.freeSwapKiB) / sample.swapKiB).toFixed(1)}% used` : 'swap disabled',
      ] : [];
      const action = next.waiting ? 'waiting for memory' : 'starting command';
      console.log(`baton-check: ${[action, next.reason, ...usage].filter(Boolean).join(' | ')}`);
    }
    if (!next.waiting) return;
    state = next;
    await setTimeout(5000);
  }
}

async function runCheck(argv) {
  const wait = argv[0] === '--wait-memory';
  const [command, ...args] = wait ? argv.slice(1) : argv;
  if (!command || command === '--help') {
    console.log('Usage: baton-check [--wait-memory] <command> [args...]');
    return command ? 0 : 2;
  }
  if (wait) await waitForMemory(JSON.parse(process.env.BATON_MEMORY_CONFIG ?? '{}'));
  const file = join(mkdtempSync(join(tmpdir(), 'baton-check-')), 'output.log');
  const fd = openSync(file, 'wx+', 0o600);
  console.log(`Log: ${file}`);
  try {
    let launchError;
    const child = spawn(command, args, { stdio: ['inherit', fd, fd] });
    const [code, signal] = await new Promise((resolve) => {
      child.on('error', (error) => { launchError = error; });
      child.on('close', (...result) => resolve(result));
    });
    if (launchError) console.error(`baton-check: ${launchError.message}`);
    const status = launchError ? (launchError.code === 'ENOENT' ? 127 : 126) : (code ?? 128 + constants.signals[signal]);
    const size = fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size, previewBytes));
    const count = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const preview = checkPreview(buffer.subarray(0, count), size > buffer.length, status === 0);
    console.log(`Exit status: ${status}${signal ? ` (${signal})` : ''}`);
    if (preview) console.log(preview);
    return status;
  } finally {
    closeSync(fd);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await runCheck(process.argv.slice(2));
