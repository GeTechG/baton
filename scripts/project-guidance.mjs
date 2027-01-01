import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function guidance(base, revision, entry) {
  if (!revision) return 'Baton could not refresh the base branch. Follow the available project instructions and verify any disputed policy against the base before relying on a change.';
  const source = `origin/${base} at ${revision}`;
  if (!entry) return `No root AGENTS.md on ${source}. Keep applicable local instructions and explicit maintainer directions.`;
  if (!/^100(644|755) blob /.test(entry)) return `No regular root AGENTS.md on ${source}. Do not follow a link for project guidance.`;
  const blob = entry.split(/\s+/)[2];
  return `Current project workflow from ${source} (AGENTS.md blob ${blob}). Before proceeding, read \`git show ${revision}:AGENTS.md\` unless you already have this exact version. ` +
    'Use its decision authority, review and escalation rules over stale root instructions in the worktree or session. ' +
    'Preserve package rules, explicit maintainer directions, permissions and human gates. Do not change the worktree to refresh instructions.';
}

export function projectGuidance(base, cwd) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const git = (...args) => execFileSync('git', args, { cwd, env, stdio: 'pipe', encoding: 'utf8', timeout: 15000 }).trim();
  const ref = 'refs/worktree/baton-guidance';
  try {
    git('fetch', '-q', '--no-tags', '--no-auto-gc', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=',
      'origin', `+refs/heads/${base}:${ref}`);
    const revision = git('rev-parse', '--verify', `${ref}^{commit}`);
    return guidance(base, revision, git('ls-tree', revision, '--', 'AGENTS.md'));
  } catch {
    return guidance(base);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(projectGuidance(process.argv[2]));
