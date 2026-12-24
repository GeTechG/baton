# Working in this repo

baton is the scheduler that may have started you on this very issue (see `skills/baton/SKILL.md`).

- **A live instance is off limits.** A checkout of this repo outside your own working directory may be the one a running
  scheduler was started from: treat it as read-only. Never edit files or run state-changing git there, never read `.env`,
  never start, stop or restart baton or the tracker (`scripts/up.sh`, `scripts/down.sh`,
  `lific service`), and never run `node baton.mjs` (even `--once`) — it acts on a real
  tracker and starts real agent runs. `node watch.mjs` and read-only `lific … list/get` are fine.
- Read `README.md` first. Keep the style: plain Node ESM, zero dependencies, `baton.mjs` stays one compact file,
  decisions live in pure functions that `baton.test.mjs` covers, a comment only where the reason is not obvious.
- Nothing instance-specific goes into the repo (ids, repo names, tokens, paths under `local/`): `config.json`, `.env`,
  `local/` and `state/` are gitignored.
- Write project and agent instructions in English. Write new Lific issue titles and descriptions in Russian, preserving
  code, commands, paths, identifiers and quoted output as written.
- New behaviour = a pure function + a test for it; update `README.md` (and `skills/baton/SKILL.md` if the rules for
  agents change) in the same change.
- There is no CI: `npm test` green is the gate. Run it before every push and say so in the PR. What tests cannot cover
  (calls to `lific`/`gh`/`git`), verify by reading the CLI's `--help` and say in the PR what stays unverified.
- A landed change takes effect only once the maintainer pulls and restarts the live instance. If it needs a
  `config.json`/`local/` edit or anything beyond `git pull` + restart, list that in the hand-off comment, one line each.
- Scheduling semantics are the maintainer's call: when an issue needs such a decision, ask instead of guessing.
