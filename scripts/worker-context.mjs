import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const limit = 6000;
const tooLong = () => new Error(`Shorten the checkpoint to ${limit} bytes or fewer`);

export function checkpointText(input) {
  const text = input.trim();
  if (!text) throw new Error('Write a checkpoint with the current findings and next step');
  const note = `${text}\n`;
  if (Buffer.byteLength(note) > limit) throw tooLong();
  return note;
}

export function readCheckpoint(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Expected a regular checkpoint file');
    if (stat.size > limit) throw tooLong();
    const buf = Buffer.alloc(limit + 1), size = readSync(fd, buf, 0, buf.length, 0);
    if (size > limit) throw tooLong();
    return buf.subarray(0, size).toString('utf8');
  } finally { closeSync(fd); }
}

async function saveCheckpoint(path) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) throw tooLong();
    chunks.push(chunk);
  }
  const text = checkpointText(Buffer.concat(chunks).toString('utf8'));
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , action] = process.argv;
  const path = process.env.BATON_CONTEXT_FILE;
  try {
    if (action === '--help') console.log('Usage: baton-context show | baton-context save < notes.md');
    else if (!path) throw new Error('Use baton-context within a Baton worker run');
    else if (action === 'show') process.stdout.write(readCheckpoint(path));
    else if (action === 'save') await saveCheckpoint(path);
    else throw new Error('Use baton-context show or baton-context save');
  } catch (e) {
    console.error(`baton-context: ${e.message}`);
    process.exitCode = 1;
  }
}
