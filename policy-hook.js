#!/usr/bin/env node
// bouchhub-agent/policy-hook.js
//
// Claude Code's PreToolUse hook for every session the agent starts. It reads
// the tool call on stdin, asks policy.decide(), and answers allow or deny.
//
// It also keeps the shared records in ~/.ai-board/ (the hub reads them):
//   ledger.jsonl    files the agents created or downloaded, deletes, installs
//   requests.jsonl  everything that needed a yes from the lead or Alex
//   approvals.json  one-time yeses the hub wrote after Alex agreed
//   policy.log      every decision, for the record
//
// It fails CLOSED: any error ends in a deny. A hook that crashed would let the
// tool run, so nothing in here is allowed to throw out of main().

const fs = require('fs');
const path = require('path');
const os = require('os');

const STATE = process.env.AI_BOARD_STATE || path.join(os.homedir(), '.ai-board');
const file = (n) => path.join(STATE, n);
const MAX_LOG = 5 * 1024 * 1024;

function answer(decision, reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason },
  }));
}

function appendJsonl(name, obj) {
  fs.mkdirSync(STATE, { recursive: true });
  const f = file(name);
  try { if (name === 'policy.log' && fs.statSync(f).size > MAX_LOG) fs.renameSync(f, f + '.1'); } catch (_) {}
  fs.appendFileSync(f, JSON.stringify(obj) + '\n');
}
function readJsonl(name) {
  try {
    return fs.readFileSync(file(name), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
  } catch (_) { return []; }
}

// What the request is about, in one line, and the key a yes is matched on.
function describe(ev) {
  const i = ev.tool_input || {};
  const what = i.command || i.file_path || i.notebook_path || i.path || i.url || i.query || JSON.stringify(i).slice(0, 300);
  return String(what).replace(/\s+/g, ' ').slice(0, 400);
}
function matchKey(ev) { return `${ev.tool_name}::${describe(ev)}`; }

// A yes from Alex counts once, for exactly this action, until it expires.
function useApproval(ev) {
  let list;
  try { list = JSON.parse(fs.readFileSync(file('approvals.json'), 'utf8')); } catch (_) { return null; }
  if (!Array.isArray(list)) return null;
  const key = matchKey(ev);
  const now = Date.now();
  const hit = list.find(a => a && a.key === key && !a.usedAt && (!a.expiresAt || a.expiresAt > now));
  if (!hit) return null;
  hit.usedAt = now;
  fs.writeFileSync(file('approvals.json'), JSON.stringify(list, null, 1));
  return hit;
}

function main(raw) {
  const policy = require('./policy');
  const ev = JSON.parse(raw);
  const ctx = {
    role: process.env.AI_ROLE || 'agent',
    workdir: process.env.AI_WORKDIR || ev.cwd,
    ledger: readJsonl('ledger.jsonl'),
  };
  const who = { role: ctx.role, provider: process.env.AI_PROVIDER || null, job: process.env.AI_JOB || null, session: ev.session_id || null };
  const d = policy.decide(ev, ctx);
  const at = new Date().toISOString();
  appendJsonl('policy.log', { at, ...who, tool: ev.tool_name, what: describe(ev), decision: d.decision, reason: d.reason });

  if (d.decision === 'allow') {
    const r = d.record || {};
    const p = d.edits;
    if (p) {
      const abs = path.resolve(ev.cwd || '.', p);
      if (!fs.existsSync(abs)) appendJsonl('ledger.jsonl', { at, kind: 'created', path: abs, ...who });
    }
    for (const x of r.created || []) if (!fs.existsSync(x)) appendJsonl('ledger.jsonl', { at, kind: 'created', path: x, ...who });
    for (const x of r.downloaded || []) appendJsonl('ledger.jsonl', { at, kind: 'downloaded', path: x, ...who });
    for (const x of r.deleted || []) appendJsonl('ledger.jsonl', { at, kind: 'deleted', path: x, ...who });
    for (const x of r.installs || []) appendJsonl('ledger.jsonl', { at, kind: 'installed', command: x, cwd: ev.cwd, ...who });
    return answer('allow', d.reason);
  }
  if (d.decision === 'never') {
    return answer('deny', `Never allowed: ${d.reason}. Don't try another way; carry on without it.`);
  }
  const yes = useApproval(ev);
  if (yes) {
    appendJsonl('ledger.jsonl', { at, kind: 'approved-use', request: yes.request, what: describe(ev), ...who });
    return answer('allow', `Approved by Alex (${yes.request})`);
  }
  const id = 'R' + Date.now().toString(36);
  appendJsonl('requests.jsonl', { id, at, ...who, cwd: ev.cwd, tool: ev.tool_name, what: describe(ev), key: matchKey(ev), reason: d.reason });
  return answer('deny', `Needs approval (${d.reason}). Request ${id} has gone to the lead, who decides or asks Alex. Don't retry it or work around it: carry on with what you can, and say in your final message that you are waiting on ${id}.`);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  try { main(input); }
  catch (e) {
    try { answer('deny', `The approval check failed (${e.message}), so this is refused to be safe.`); } catch (_) { process.exit(2); }
  }
});
process.on('uncaughtException', (e) => { try { process.stderr.write(`policy hook: ${e.message}\n`); } catch (_) {} process.exit(2); });
