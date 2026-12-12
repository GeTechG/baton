#!/usr/bin/env node
// Live view of what the agents are doing: one line per tool call / message of every agent run (new lines of
// <stateDir>/logs/<KEY>.log, the agent CLI's stream-json output), plus baton's own decisions (new lines of
// <stateDir>/bridge.log). Read-only; run it in a spare terminal pane: `node watch.mjs`. `node watch.mjs <KEY>` is the
// detailed view of one issue, from the start of its log: what baton opens in a Herdr tab per issue (cfg.herdr).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const c = (n, s) => (process.stdout.isTTY ? `\x1b[${n}m${s}\x1b[0m` : s);
const one = (s, n = 160) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const text = (x) => (Array.isArray(x) ? x.map((b) => b.text ?? '').join(' ') : x);

// Translate Codex and agy events into the content blocks both log views already render.
function blocks(ev) {
  if (Array.isArray(ev?.message?.content)) return ev.message.content;
  const result = (content, is_error) => [{ type: 'tool_result', content, is_error }];
  const tool = (name, input) => [{ type: 'tool_use', name, input }];
  if (ev?.event === 'step_update') {
    const s = ev.step_update;
    if (s?.step_type !== 'tool' && !s?.tool_info && !s?.subagent_info) return [];
    const name = s.tool_name ?? s.tool_info?.name ?? 'tool';
    if (s.state === 'ACTIVE') {
      return s.subagent_info?.subagents?.length
        ? tool(name, { description: s.subagent_info.subagents.map((a) => [a.type_name, a.role].filter(Boolean).join(': ')).join(', ') })
        : tool(name, s.tool_info?.parameters ?? {});
    }
    if (s.state === 'DONE' || s.state === 'ERROR') {
      const out = s.tool_info?.error?.message ?? s.tool_info?.output ?? (s.subagent_info?.subagents ? `${name}: ${s.state.toLowerCase()}` : '');
      const failed = s.state === 'ERROR' || !!s.tool_info?.error || (name === 'run_command' && /^Command exited with code [1-9]\d*\./.test(s.tool_info?.output ?? ''));
      return result(out, failed);
    }
    return [];
  }
  if (ev?.event === 'result') {
    const r = ev.result ?? {};
    if ((r.status && r.status !== 'SUCCESS') || r.error) return result(r.error || r.status, true);
    return r.response?.trim() ? [{ type: 'text', text: r.response }] : [];
  }
  const i = ev?.item, started = ev?.type === 'item.started', done = ev?.type === 'item.completed';
  if (ev?.type === 'turn.failed' || ev?.type === 'error') return result(ev.error?.message ?? ev.message, true);
  if (!i || !(started || done)) return [];
  switch (i.type) {
    case 'agent_message': return done ? [{ type: 'text', text: i.text }] : [];
    case 'reasoning': return done ? [{ type: 'thinking', thinking: i.text }] : [];
    case 'command_execution': return started ? tool('Shell', { command: i.command })
      : result(i.aggregated_output || (i.exit_code != null ? `exit ${i.exit_code}` : i.status),
        i.status === 'failed' || i.status === 'declined' || (i.exit_code != null && i.exit_code !== 0));
    case 'mcp_tool_call': return started ? tool(`${i.server}/${i.tool}`, i.arguments ?? {})
      : result(i.error?.message ?? text(i.result?.content), i.status === 'failed');
    case 'file_change': {
      const files = (i.changes ?? []).map((f) => `${f.kind} ${f.path}`).join(', ');
      return !done ? [] : i.status === 'failed' ? result(`Patch failed: ${files}`, true) : tool('Patch', { description: files });
    }
    case 'collab_tool_call': return started ? tool(i.tool, { description: i.prompt || (i.receiver_thread_ids ?? []).join(', ') })
      : result(`${i.tool}: ${i.status}`, i.status === 'failed');
    case 'web_search': return done ? tool('Search', { description: i.query }) : [];
    case 'error': return result(i.message, true);
    default: return [];
  }
}

// One line of an agent log (a stream-json event, or anything else printed raw) -> what is worth showing of it:
// [{ kind: 'tool' | 'error' | 'text', tool?, text }] — a tool call, a failed tool result, something the agent said.
export function say(raw) {
  let ev; try { ev = JSON.parse(raw); } catch { return one(raw) ? [{ kind: 'text', text: one(raw, 300) }] : []; }
  return blocks(ev).flatMap((b) => {
    const i = b.input ?? {};
    if (b.type === 'tool_use') return [{ kind: 'tool', tool: b.name ?? 'tool', text: one(i.description ?? i.toolSummary ?? i.command ?? i.CommandLine ?? i.file_path ?? i.Path ?? i.TargetFile ?? i.pattern ?? i.Pattern ?? i.query ?? i.Query ?? i.prompt ?? i.Prompt ?? (i.ServerName && i.ToolName ? `${i.ServerName}/${i.ToolName}` : null) ?? JSON.stringify(i)) }];
    if (b.type === 'tool_result') return b.is_error ? [{ kind: 'error', text: one(text(b.content), 140) }] : [];
    return b.type === 'text' && one(b.text) ? [{ kind: 'text', text: one(b.text, 300) }] : [];
  });
}
export const plain = (e) => (e.kind === 'tool' ? `${e.tool} ${e.text}` : e.kind === 'error' ? `✖ ${e.text}` : e.text);
export const lines = (key, raw, t) => say(raw).map((e) => `${c(2, t)} ${c(36, key)} ` +
  (e.kind === 'tool' ? `${c(33, e.tool)} ${e.text}` : e.kind === 'error' ? c(31, `  ✖ ${e.text}`) : c(1, e.text)));

export function runModel(run) {
  const model = run.model ?? run.usage?.model;
  return model ? [model, run.effort ?? run.usage?.effort].filter(Boolean).join(' · ') : '';
}

export function activeRunLabels(runs, key) {
  return Object.entries(runs).flatMap(([issue, run]) => {
    if ((key && issue !== key) || !run.pid || run.from == null) return [];
    const model = runModel(run);
    return model ? [`◆ ${issue} · run #${run.total} · ${run.agent} · ${model}`] : [];
  });
}

// The detailed view. One line of an agent log -> terminal lines in the manner of Claude Code's own screen: what the
// agent said in full, every tool call with its main argument (the skill a Skill call loads, the command, the file),
// the head of every tool result, its thinking, the session's start and its outcome. c(code, text) colours.
const head = (s, n) => { const l = String(s ?? '').trimEnd().split('\n'); return [...l.slice(0, n).map((x) => x.slice(0, 240)), ...(l.length > n ? [`… +${l.length - n} lines`] : [])]; };
const arg = (name, i) => (name === 'Skill' ? i.skill : i.command ?? i.CommandLine ?? i.file_path ?? i.Path ?? i.TargetFile ?? i.pattern ?? i.Pattern ?? i.description ?? i.toolSummary ?? i.prompt ?? i.Prompt ?? i.query ?? i.Query ?? i.url ?? (i.ServerName && i.ToolName ? `${i.ServerName}/${i.ToolName}` : null) ?? JSON.stringify(i));
export function detail(raw, c = (n, s) => s) {
  let ev; try { ev = JSON.parse(raw); } catch { return raw.trim() ? [raw] : []; }
  if (ev?.event === 'init') return ['', c(2, `◆ session ${ev.conversation_id}${ev.init?.model ? ` · ${ev.init.model}` : ''}`)];
  if (ev?.type === 'thread.started') return ['', c(2, `◆ session ${ev.thread_id}`)];
  if (ev?.type === 'turn.completed') return ['', c(32, '◆ turn completed')];
  if (ev?.type === 'system') return ev.subtype === 'init' ? ['', c(2, `◆ session ${ev.session_id} · ${ev.model}`)] : [];
  if (ev?.type === 'result') return ['', c(ev.is_error ? 31 : 32, `◆ ${ev.subtype}: ${ev.num_turns} turns, ${Math.round(ev.duration_ms / 60000)} min, $${ev.total_cost_usd?.toFixed(2)}`)];
  const sub = ev?.parent_tool_use_id ? '  ' : ''; // a subagent's lines are indented
  const out = blocks(ev).flatMap((b) => {
    if (b.type === 'text' && ev.type !== 'assistant' && ev.type !== 'item.completed' && ev.event !== 'result') return head(b.text.trim(), 2).map((l) => c(2, `${sub}  ${l}`)); // text given to the agent (a loaded skill): its head
    if (b.type === 'text' && b.text?.trim()) return ['', ...b.text.trim().split('\n').map((l, n) => `${sub}${n ? '  ' : `${c(1, '●')} `}${l}`)];
    if (b.type === 'thinking' && b.thinking?.trim()) return [c(2, `${sub}∴ ${one(b.thinking, 300)}`)];
    if (b.type === 'tool_use') return ['', ...head(arg(b.name, b.input ?? {}), 6).map((l, n, all) => `${sub}${n ? '    ' : `${c(33, '●')} ${c(1, b.name)}(`}${l}${n === all.length - 1 ? ')' : ''}`)];
    if (b.type === 'tool_result') return head(text(b.content) || '(no output)', 4).map((l, n) => c(b.is_error ? 31 : 2, `${sub}  ${n ? ' ' : '⎿'} ${l}`));
    return [];
  });
  if (ev?.event === 'result') {
    const r = ev.result ?? {};
    out.push('', c(r.status === 'SUCCESS' ? 32 : 31, `◆ ${(r.status ?? 'result').toLowerCase()}: ${r.num_turns ?? 0} turns, ${Math.round((r.duration_seconds ?? 0) / 60)} min`));
  }
  return out;
}

async function main() {
  const CFG = JSON.parse(readFileSync(process.env.BATON_CONFIG ?? resolve(ROOT, 'config.json'), 'utf8'));
  const DIR = resolve(ROOT, CFG.stateDir ?? 'state'), pos = new Map(), KEY = process.argv[2]; // file -> bytes already shown
  const fresh = (f) => { // text appended since the last look; a file first seen mid-run starts at its end
    if (!existsSync(f)) return '';
    const size = statSync(f).size, from = pos.get(f) ?? (KEY ? 0 : size);
    pos.set(f, size);
    return size > from ? readFileSync(f).subarray(from).toString('utf8') : '';
  };
  console.log(c(2, `baton watch — ${KEY ?? DIR} — Ctrl+C to quit`));
  let shown = new Set();
  for (;; await new Promise((r) => setTimeout(r, KEY ? 1000 : 3000))) {
    try {
      for (const l of fresh(`${DIR}/bridge.log`).split('\n').filter((x) => x && (!KEY || x.includes(` ${KEY} `)))) console.log(c(35, `baton  ${l}`));
      if (KEY) {
        for (const raw of fresh(`${DIR}/logs/${KEY}.log`).split('\n')) for (const l of detail(raw, c)) console.log(l);
      } else for (const f of existsSync(`${DIR}/logs`) ? readdirSync(`${DIR}/logs`).filter((x) => x.endsWith('.log')) : []) {
        const t = new Date().toTimeString().slice(0, 8);
        for (const raw of fresh(`${DIR}/logs/${f}`).split('\n').filter(Boolean)) for (const l of lines(f.slice(0, -4), raw, t)) console.log(l);
      }
      const file = `${DIR}/runs.json`, runs = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
      const active = new Set(activeRunLabels(runs, KEY));
      for (const label of active) if (!shown.has(label)) console.log(c(36, label));
      shown = active;
    } catch (e) { console.log(c(31, `watch error: ${one(e.message, 120)}`)); }
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main();
