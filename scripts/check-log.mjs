import { spawn } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, readSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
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

async function runCheck([command, ...args]) {
  if (!command || command === '--help') {
    console.log('Usage: baton-check <command> [args...]');
    return command ? 0 : 2;
  }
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
