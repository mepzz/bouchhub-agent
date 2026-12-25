// bouchhub-agent/claude.js
//
// Drives autonomous coding-agent CLIs on this machine so BouchHub can improve
// itself. Originally Claude-only; now multi-provider so several agents can work
// the roadmap in parallel, each in its OWN clone:
//   • claude → Claude Code CLI      (folder BouchHub2)      — gated on Max usage
//   • codex  → OpenAI Codex CLI     (folder BouchHub-Codex) — signed into ChatGPT
//   • gemini → Google Gemini CLI    (folder BouchHub-Gemini)
//
// Each provider: resolveBin() locates its CLI, work() launches it hidden in the
// background teeing output to a per-provider log, preflight() checks it's ready,
// and a per-provider single-session lock stops two sessions sharing one git tree.
// Claude also exposes status() (Max usage gate); the others are always-runnable.

const { spawn } = require('child_process');
const os = require('os');
const path = require('path');

// ── Providers ────────────────────────────────────────────────────────────────
// Each provider's CLI has a slightly different shape. subcmd/pipeFlag/flags
// describe how to invoke it; env `<PROVIDER>_FLAGS` / `<PROVIDER>_BIN` override
// defaults if a CLI version needs different flags or an explicit path.
// EVERY provider now gets its prompt via STDIN. The npm CLIs resolve to .cmd
// batch shims on Windows, and cmd.exe TRUNCATES a multi-line argument at the
// first blank line — so an 'arg' prompt delivered only its first paragraph.
// For the handoff that meant the role line arrived but the ASSIGNED ITEM never
// did: sessions said "no task assigned", improvised, and the claimed item
// looped through strikes forever. Piping the prompt file into stdin (as codex
// always did) delivers it byte-for-byte. `pipeFlag` is any flag the CLI needs
// to read the piped prompt in non-interactive mode (claude: -p print mode).
// ── The approval list ────────────────────────────────────────────────────────
// Claude sessions used to start with every permission check switched off.
// Now they start in dontAsk mode with policy-hook.js deciding EVERY tool call
// from the fixed list in policy.js: what is on it runs, the rest is refused
// with a request queued for the lead or Alex, and nothing waits at a prompt
// (dontAsk never prompts, it refuses). Codex keeps its own sandbox instead:
// it may write its work folder (not .git) and reach the network, nothing else.
const POLICY_SETTINGS = path.join(__dirname, 'policy-settings.json');
const POLICY_HOOK = path.join(__dirname, 'policy-hook.js');
function policySettings() {
  return {
    permissions: { defaultMode: 'dontAsk' },
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `"${process.execPath}" "${POLICY_HOOK}"`, timeout: 20 }] }] },
  };
}
function ensurePolicySettings() {
  const fs = require('fs');
  const want = JSON.stringify(policySettings(), null, 1);
  let have = null;
  try { have = fs.readFileSync(POLICY_SETTINGS, 'utf8'); } catch (_) {}
  if (have !== want) fs.writeFileSync(POLICY_SETTINGS, want);
  return POLICY_SETTINGS;
}
const POLICY_FLAGS = `--permission-mode dontAsk --settings "${POLICY_SETTINGS}"`;
const CODEX_SANDBOX = '-s workspace-write -c sandbox_workspace_write.network_access=true -c windows.sandbox=unelevated --skip-git-repo-check';
const CODEX_READONLY = '-s read-only -c windows.sandbox=unelevated --skip-git-repo-check';

// Before a session starts, prove the hook is there and refuses what it should:
// a missing or broken hook would let every tool run.
function policySelfTest() {
  const { spawnSync } = require('child_process');
  ensurePolicySettings();
  const probe = (ev) => {
    const r = spawnSync(process.execPath, [POLICY_HOOK], {
      input: JSON.stringify(ev), encoding: 'utf8', timeout: 15000, windowsHide: true,
      env: { ...process.env, AI_ROLE: 'agent', AI_PROVIDER: 'selftest', AI_BOARD_STATE: path.join(os.tmpdir(), 'ai-board-selftest') },
    });
    try { return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision; } catch (_) { return null; }
  };
  const read = probe({ tool_name: 'Read', tool_input: { file_path: __filename }, cwd: os.homedir() });
  const secret = probe({ tool_name: 'Read', tool_input: { file_path: path.join(os.homedir(), '.ssh', 'id_rsa') }, cwd: os.homedir() });
  const edit = probe({ tool_name: 'Edit', tool_input: { file_path: POLICY_HOOK }, cwd: os.homedir() });
  const ok = read === 'allow' && secret === 'deny' && edit === 'deny';
  return { ok, read, secret, edit };
}

const PROVIDERS = {
  claude: {
    cli: 'claude', binEnv: 'CLAUDE_BIN', defaultFolder: 'BouchHub2',
    subcmd: '', promptVia: 'stdin', pipeFlag: '-p', usageGate: true,
    flags: (auto) => `--verbose${auto ? ' ' + POLICY_FLAGS : ''}`,
  },
  codex: {
    cli: 'codex', binEnv: 'CODEX_BIN', defaultFolder: 'BouchHub-Codex',
    subcmd: 'exec', promptVia: 'stdin', pipeFlag: '', usageGate: false,
    flags: (auto) => (auto ? CODEX_SANDBOX : ''),
    modelOpt: '--model',
  },
  gemini: {
    // Gemini's non-interactive mode reads piped stdin directly (no flag needed).
    cli: 'gemini', binEnv: 'GEMINI_BIN', defaultFolder: 'BouchHub-Gemini',
    subcmd: '', promptVia: 'stdin', pipeFlag: '', usageGate: false,
    flags: (auto) => (auto ? '--yolo' : ''),
    modelOpt: '-m',
  },
  // A second Claude ORG under the same login. The CLI has no org flag, so we pin
  // this provider to the other org by running the same `claude` binary with
  // CLAUDE_CONFIG_DIR pointed at a config dir that's logged into that org (set
  // CLAUDE2_CONFIG_DIR in the agent .env). Own work folder + own usage gate, so
  // the two orgs build different items in parallel and each has its own limit.
  claude2: {
    cli: 'claude', binEnv: 'CLAUDE2_BIN', defaultFolder: 'BouchHub-Claude2',
    subcmd: '', promptVia: 'stdin', pipeFlag: '-p', usageGate: true,
    flags: (auto) => `--verbose${auto ? ' ' + POLICY_FLAGS : ''}`,
  },
  // The Creature Studio's Lead: the same Claude CLI and (by default) the same
  // org as `claude`, but its OWN provider so it gets its own single-session
  // lock — the Lead reviews while a worker builds — and its own clone. The hub
  // picks its model per launch (work({ model })); nothing is pinned here.
  // LEAD_CONFIG_DIR may point it at another org, like claude2.
  lead: {
    cli: 'claude', binEnv: 'LEAD_BIN', defaultFolder: 'PartyGame-Lead',
    subcmd: '', promptVia: 'stdin', pipeFlag: '-p', usageGate: true,
    flags: (auto) => `--verbose${auto ? ' ' + POLICY_FLAGS : ''}`,
  },
  // Alex's lead: his one contact in AlexBot's DMs. Its own provider, so it has
  // its own lock and never blocks the Creature Studio's Lead; it runs through
  // leadStart() below rather than work(). ALEXLEAD_CONFIG_DIR may pin another org.
  alexlead: {
    cli: 'claude', binEnv: 'ALEXLEAD_BIN', defaultFolder: path.join('..', 'bouch-projects'),
    subcmd: '', promptVia: 'stdin', pipeFlag: '-p', usageGate: true,
    flags: (auto) => `--verbose${auto ? ' ' + POLICY_FLAGS : ''}`,
  },
};
// The flag that gets a CLI PAST its interactive gate — the folder-trust dialog,
// onboarding, a tool-permission prompt. Autonomous work already passes it; the
// completion path did not, on the theory that a text completion needs no tool
// permissions. But the gate blocks BEFORE the prompt runs, so without this the
// deputy's escalation sat at a trust dialog for the full timeout every time the
// CLI's trust state reset (a self-update, a new work folder). It never needed a
// tool — it needed to not be asked.
//
// The permission checks now stay ON: dontAsk also never shows a dialog, it
// refuses instead, which is what keeps these calls from hanging.
const BYPASS = {
  claude: POLICY_FLAGS,
  claude2: POLICY_FLAGS,
  lead: POLICY_FLAGS,
  alexlead: POLICY_FLAGS,
  codex: CODEX_READONLY,
  gemini: '--yolo',
};
// The voice assistant is Alex talking live, through the hub's own tools over
// MCP; its tool list is fixed by the hub (allowedTools). It keeps the old flags.
const VOICE_BYPASS = {
  claude: '--dangerously-skip-permissions',
  claude2: '--dangerously-skip-permissions',
  lead: '--dangerously-skip-permissions',
  codex: '--dangerously-bypass-approvals-and-sandbox',
  gemini: '--yolo',
};

function providerOf(name) { return PROVIDERS[name] || PROVIDERS.claude; }
function providerFlags(name, auto, model) {
  const env = process.env[`${envKey(name)}_FLAGS`];
  const base = env != null ? env : providerOf(name).flags(auto);
  const m = modelFlag(name, model);
  return m ? `${base} ${m}`.trim() : base;
}
// The per-launch model, spelled the way each CLI spells it. This used to be
// Claude-only on the theory that "codex/gemini pick models their own way" —
// they do not. The hub stored gpt-6-astra, logged "session started
// [gpt-6-astra]", dropped the flag here, and codex ran its own default. An
// agent on the wrong model looks identical to one on the right model, so a
// setting that is silently ignored is worse than no setting at all.
//
// The value is reduced to [A-Za-z0-9._-]: it lands on a PowerShell command
// line, so anything else is dropped rather than quoted.
function modelOptFor(name) {
  const p = providerOf(name);
  return p.modelOpt || (p.cli === 'claude' ? '--model' : '');
}
function modelFlag(name, model) {
  if (!model) return '';
  const opt = modelOptFor(name);
  if (!opt) return '';
  const clean = String(model).replace(/[^A-Za-z0-9._-]/g, '');
  return clean ? `${opt} ${clean}` : '';
}
// Env-var-safe upper-case key for a provider name (hyphens → underscores).
function envKey(name) { return String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_'); }

// A Claude account can belong to several orgs and the CLI exposes no org flag —
// the active org lives in the config dir's .credentials.json. So we pin a
// provider to an org via CLAUDE_CONFIG_DIR: point <PROVIDER>_CONFIG_DIR at a dir
// logged into that org. `claude` also honours the standard CLAUDE_CONFIG_DIR.
// Separate dirs are REQUIRED for concurrent Claude sessions (a shared ~/.claude
// corrupts .claude.json / races credentials on Windows).
function configDirFor(name) { return process.env[`${envKey(name)}_CONFIG_DIR`] || ''; }
function providerEnv(name) {
  const dir = configDirFor(name);
  const env = dir ? { CLAUDE_CONFIG_DIR: dir } : {};
  // SUBSCRIPTION ONLY — never metered API credits. The Claude CLI bills an
  // ANTHROPIC_API_KEY when one is present (and can silently fall back to it the
  // moment the Max subscription window is exhausted). Blank it (+ the auth token)
  // for the claude-family providers so the CLI always uses the logged-in Max
  // subscription in the config dir, and simply WAITS for the window to reset
  // instead of spending credits. Empty string (not delete) so it survives being
  // merged over process.env at the spawn sites.
  if (providerOf(name).cli === 'claude') {
    env.ANTHROPIC_API_KEY = '';
    env.ANTHROPIC_AUTH_TOKEN = '';
  }
  // Who is asking, for the approval list's hook.
  env.AI_ROLE = name === 'alexlead' ? 'lead' : 'agent';
  env.AI_PROVIDER = name;
  return env;
}

// Per-provider log so parallel sessions don't interleave. Claude keeps the
// original filename for backward compatibility with existing tooling.
function logPathFor(name) {
  return path.join(os.tmpdir(), name === 'claude' ? 'bouchhub-autopilot.log' : `bouchhub-autopilot-${name}.log`);
}
const LOG_PATH = logPathFor('claude');

function workFolderFor(name) {
  const p = providerOf(name);
  const override = process.env[`${name.toUpperCase()}_WORK_FOLDER`];
  return override || path.join(os.homedir(), 'Downloads', p.defaultFolder);
}

// ── Per-provider single-session lock ─────────────────────────────────────────
// At most ONE session per provider (they'd fight over one git tree otherwise).
const _locks = {}; // name → { child, startedAt, pid }
function workBusy(name) {
  const w = _locks[name];
  if (!w || !w.child) return null;
  if (w.child.exitCode !== null || w.child.killed) return null;
  const ageMin = Math.round((Date.now() - w.startedAt) / 60000);
  if (ageMin >= 180) return null; // a >3h session is treated as stale/hung
  return { pid: w.pid, ageMin };
}

// Kill the process AND what it started.
//
// These are spawned with shell:true, so the child is cmd.exe and the CLI is its
// grandchild. child.kill() kills the shell and leaves the CLI running — which
// matters here more than most places, because a CLI sitting forever at an
// interactive prompt is exactly the failure that trips the timeout. Every
// timed-out call was leaving a live claude.exe behind, on a machine already
// short of memory.
function killTree(child) {
  if (!child || child.pid == null || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    // /t takes the children with it, /f because a process stuck on stdin will
    // not leave politely.
    try {
      require('child_process').execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], () => {});
      return;
    } catch (_) { /* fall through to the plain kill */ }
  } else {
    // The shell is the group leader; the negative pid takes the group.
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch (_) { /* not a group leader */ }
  }
  try { child.kill('SIGKILL'); } catch (_) {}
}

function run(cmd, args, { timeoutMs = 60000, cwd, env, stdinFile } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', inFd = null;
    // Feed a file on the child's stdin when asked (used by complete() so a long
    // prompt reaches `claude -p` without any shell-quoting/truncation).
    let stdin = 'ignore';
    if (stdinFile) { try { inFd = require('fs').openSync(stdinFile, 'r'); stdin = inFd; } catch (_) { stdin = 'ignore'; } }
    const child = spawn(cmd, args, {
      cwd, shell: true, windowsHide: true,
      // POSIX only: makes the shell a process-group leader so killTree can take
      // the whole group. Without it the group kill has nothing to aim at, the
      // fallback kills only the shell, and the grandchild keeps the stdout pipe
      // open — so `close` never fires and the timeout does not actually end the
      // call. Left off on Windows, where taskkill /t handles the tree and
      // detaching changes console behaviour for no gain.
      detached: process.platform !== 'win32',
      env: env ? { ...process.env, ...env } : process.env,
      stdio: [stdin, 'pipe', 'pipe'],
    });
    let timedOut = false;
    const finish = (code, e) => {
      clearTimeout(killer);
      if (inFd != null) { try { require('fs').closeSync(inFd); } catch (_) {} }
      resolve({ code, out, err: e || err, timedOut });
    };
    const killer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', (code) => finish(code));
    child.on('error', (e) => finish(-1, e.message));
  });
}

function q(p) { return /\s/.test(p) && !/^".*"$/.test(p) ? `"${p}"` : p; }

// ─── Locate a provider's CLI ─────────────────────────────────────────────────
// A background agent doesn't always inherit the interactive shell's PATH, so a
// bare `claude`/`codex`/`gemini` can fail even when installed. Search hard:
// where/which, then common install locations, then a --version probe. Cached.
const _bins = {};    // name → resolved bin (quoted)
const _search = {};  // name → search trace
function binCandidates(name) {
  const p = providerOf(name);
  const cli = p.cli;
  const home = os.homedir();
  const A = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const L = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const list = [process.env[p.binEnv], cli].filter(Boolean);
  if (process.platform === 'win32') {
    list.push(`${cli}.cmd`, `${cli}.exe`,
      path.join(A, 'npm', `${cli}.cmd`),
      path.join(A, 'npm', `${cli}.ps1`),
      path.join(L, 'Programs', cli, `${cli}.exe`),
      path.join(home, '.local', 'bin', `${cli}.exe`),
      path.join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', `${cli}.exe`));
  } else {
    list.push(`/usr/local/bin/${cli}`, `/opt/homebrew/bin/${cli}`,
      path.join(home, '.local', 'bin', cli), path.join(home, '.npm-global', 'bin', cli));
  }
  return [...new Set(list.filter(Boolean))];
}
// Is a cached binary path (quoted or not) a real file path that no longer
// exists? A bare command name has no slash and is left to PATH, so it is never
// "gone". This is what a native reinstall does to an old npm `claude.cmd`.
function binGone(bin) {
  const raw = String(bin || '').replace(/^"|"$/g, '');
  if (!/[\\/]/.test(raw)) return false;
  try { return !require('fs').existsSync(raw); } catch (_) { return false; }
}
async function resolveBin(name = 'claude') {
  // The cache is for the life of the process, so a CLI that moved or was
  // reinstalled used to stay poisoned until the agent restarted — and the voice
  // path (which reads this cache) kept launching a path that no longer existed.
  // Re-check the file; if it is gone, forget it and search again.
  if (_bins[name] && binGone(_bins[name])) { delete _bins[name]; delete _search[name]; }
  if (_bins[name]) return _bins[name];
  const cli = providerOf(name).cli;
  const trace = _search[name] = [];
  const fs = require('fs');
  try {
    const r = await run(process.platform === 'win32' ? 'where' : 'which', [cli], { timeoutMs: 8000 });
    const lines = `${r.out}`.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const best = process.platform === 'win32'
      ? (lines.find(l => /\.cmd$/i.test(l)) || lines.find(l => /\.exe$/i.test(l)) || lines.find(l => /\.bat$/i.test(l)) || lines[0])
      : lines[0];
    trace.push(`where/which → ${r.code === 0 && best ? best : 'not found'}`);
    if (r.code === 0 && best) { _bins[name] = q(best); return _bins[name]; }
  } catch (e) { trace.push(`where/which errored: ${e.message}`); }
  for (const bin of binCandidates(name)) {
    if (/[\\/]/.test(bin)) {
      try { if (fs.existsSync(bin)) { trace.push(`found file: ${bin}`); _bins[name] = q(bin); return _bins[name]; } } catch (_) {}
    }
  }
  for (const bin of binCandidates(name)) {
    try {
      const r = await run(q(bin), ['--version'], { timeoutMs: 10000 });
      if (r.code === 0 && /\d/.test(`${r.out}`)) { trace.push(`ran: ${bin}`); _bins[name] = q(bin); return _bins[name]; }
    } catch (_) {}
  }
  trace.push('exhausted all known locations');
  return null;
}
// Back-compat alias used elsewhere/tests.
async function resolveClaude() { return resolveBin('claude'); }

// Did a run fail because the binary itself could not be launched (as opposed to
// the CLI running and erroring)? This is the signature of a stale cached path —
// e.g. an old npm `claude.cmd` that a native reinstall has since replaced with
// `~\.local\bin\claude.exe`. When we see it we drop the cache and re-resolve.
function looksLikeMissingBinary(r) {
  if (!r) return false;
  if ((r.out || '').trim()) return false;                 // it produced output → it ran
  const blob = `${r.err || ''}`;
  return /is not recognized as (?:an internal|the name)|ENOENT|cannot find (?:the )?path|no such file|command not found|系统找不到/i.test(blob);
}
// Forget a resolved binary so the next call searches again from scratch.
function forgetBin(name) { delete _bins[name]; delete _search[name]; }

// Parse a usage blob into { usedPct, resetsInMin } (Claude Max only).
function parseUsage(text) {
  const t = (text || '').replace(/\[[0-9;]*m/g, '');
  let usedPct = null, resetsInMin = null;
  const pct = t.match(/(\d{1,3})\s*%\s*(?:of|used|used\b)/i) || t.match(/used\D{0,12}(\d{1,3})\s*%/i) || t.match(/(\d{1,3})\s*%/);
  if (pct) { const n = parseInt(pct[1], 10); if (n >= 0 && n <= 100) usedPct = n; }
  const relHM = t.match(/reset[^0-9]*?(\d+)\s*h(?:\s*(\d+)\s*m)?/i);
  const relM = t.match(/reset[^0-9]*?(\d+)\s*m\b/i);
  if (relHM) {
    resetsInMin = parseInt(relHM[1], 10) * 60 + parseInt(relHM[2] || '0', 10);
  } else if (relM) {
    resetsInMin = parseInt(relM[1], 10);
  } else {
    const at = t.match(/reset[^0-9]*at\s*(\d{1,2}):(\d{2})\s*(am|pm)?/i);
    if (at) {
      const now = new Date();
      let h = parseInt(at[1], 10); const m = parseInt(at[2], 10);
      const ap = (at[3] || '').toLowerCase();
      if (ap === 'pm' && h < 12) h += 12;
      if (ap === 'am' && h === 12) h = 0;
      const target = new Date(now); target.setHours(h, m, 0, 0);
      if (target <= now) target.setDate(target.getDate() + 1);
      resetsInMin = Math.round((target - now) / 60000);
    }
  }
  return { usedPct, resetsInMin, raw: t.slice(0, 500) };
}
function parseLimit(text) {
  const t = (text || '').replace(/\[[0-9;]*m/g, '');
  const limited = /usage limit|rate.?limit|limit reached|limit will reset|you(?:'ve| have) reached/i.test(t);
  if (!limited) return { limited: false, resetsInMin: null };
  const { resetsInMin } = parseUsage(t);
  return { limited: true, resetsInMin };
}

// Whether a provider may run right now. Only Claude has a usage gate; Codex and
// Gemini have no scriptable usage, so they report always-runnable.
async function status(provider = 'claude') {
  // Cheap first: if a work session is already running for this provider, say so
  // and DON'T spend a real API call probing usage — the dispatcher only needs to
  // know it's busy. This lets the hub poll often (to refresh live status) without
  // burning Max quota while a session is in flight.
  const busyNow = workBusy(provider);
  if (busyNow) return { provider, busy: true, pid: busyNow.pid, ageMin: busyNow.ageMin, usedPct: null, resetsInMin: null, limited: false, readable: false, raw: `${provider} session running (${busyNow.ageMin}m)` };

  const bin = await resolveBin(provider);
  if (!bin) return { provider, busy: false, usedPct: null, resetsInMin: null, limited: false, readable: false, raw: `${provider} CLI not found on this PC` };
  if (!providerOf(provider).usageGate) {
    return { provider, busy: false, usedPct: null, resetsInMin: null, limited: false, readable: false, raw: `${provider}: no usage gate` };
  }
  // ONE fast rate-limit probe. We used to also try `claude -p /usage` twice for a
  // session %, but the CLI never exposes it to scripts, so those two calls just
  // added ~60s per cycle and made the dashboard sit on "checking usage". Gone.
  const probe = await run(bin, ['-p', 'ok', '--output-format', 'json'], { timeoutMs: 40000, env: providerEnv(provider) });
  const text = `${probe.out}\n${probe.err}`;
  let apiError = null, cliErrored = false, cliMessage = null;
  try {
    const j = JSON.parse(probe.out);
    apiError = j.api_error_status;
    cliErrored = !!j.is_error;
    if (typeof j.result === 'string') cliMessage = j.result;
  } catch (_) {}
  const lim = parseLimit(text);
  const limited = lim.limited || apiError === 429 || /429/.test(String(apiError || ''));
  // A dead login looks nothing like a usage limit, but it used to report the
  // same cheerful "not rate-limited" — which sent a whole debugging session
  // after a concurrency ghost while the real answer was an expired OAuth token.
  const authProblem = authFailure(text);
  // A probe can fail for reasons that aren't a dead login. Say which it is
  // rather than filing everything under "not logged in" — the two need
  // completely different fixes.
  const otherProblem = authProblem || limited ? null
    : (cliErrored ? (cliMessage || 'the CLI reported an error but gave no message')
      : probe.code !== 0 ? ((probe.err || probe.out || '').trim() || `exit ${probe.code}`)
        : null);
  const authOk = !authProblem && !otherProblem;
  return {
    provider, busy: false, usedPct: null, readable: false, limited, resetsInMin: lim.resetsInMin,
    authOk,
    // Where this provider's login actually lives, so a re-login goes to the
    // right place: the agent may run as a different Windows user than you.
    configDir: configDirFor(provider) || path.join(os.homedir(), '.claude'),
    raw: (authProblem ? `NOT LOGGED IN — ${authProblem}`
      : otherProblem ? `PROVIDER ERROR — ${otherProblem}`
        : limited ? text : 'not rate-limited').slice(0, 300),
  };
}

// The provider CLIs report a dead/expired login as ordinary output, so it has to
// be recognised by text. Kept in one place: complete() and status() must agree.
// Both halves must appear on the SAME line: "session expired" on its own shows
// up in perfectly good model output (a clip about an expired in-game session),
// so a failure word only counts when something authentication-shaped is with it.
const AUTH_ANCHOR = /\b(oauth|authenticat\w*|credentials?|api[ _-]?key|log ?in|logged in|unauthori[sz]ed|401)\b/i;
const AUTH_FAILED = /\b(expired|invalid|failed|failure|revoked|refresh\w*|required|missing|denied|not)\b/i;
function authFailure(text) {
  for (const raw of String(text || '').split('\n')) {
    const s = raw.trim();
    if (!s) continue;
    // --output-format json puts the human message in `result`, hundreds of
    // characters into a single line. Reporting the first 200 chars of THAT is
    // all session ids and token counts — the one sentence you need is cut off.
    const msg = jsonResult(s) || s;
    if (AUTH_ANCHOR.test(msg) && AUTH_FAILED.test(msg)) return excerpt(msg);
  }
  return null;
}
function jsonResult(line) {
  if (line[0] !== '{') return null;
  try { const j = JSON.parse(line); return typeof j.result === 'string' ? j.result : null; }
  catch (_) { return null; }
}
// Quote the part that actually matched, not whatever happened to come first.
function excerpt(s) {
  const m = AUTH_ANCHOR.exec(s);
  const from = Math.max(0, (m ? m.index : 0) - 60);
  return (from ? '…' : '') + s.slice(from, from + 200);
}

// ── One-shot completion on the owner's SUBSCRIPTION (no API cost) ─────────────
// Runs the provider CLI in print/one-shot mode and returns its reply text. The
// prompt is fed on stdin so long/multi-line prompts arrive intact. This is what
// lets the hub's LLM features (Ideas, project to-dos, …) run on the Max/Pro
// subscription instead of the metered API — the same account the handoff uses.
// `allowTools` pre-approves specific tools (e.g. ['Read']) so a completion can
// LOOK at files — the clip judge needs to open frame grabs. Left empty the call
// stays exactly as it was: pure text, no tools, nothing to approve.
async function complete({ provider = 'claude', prompt, timeoutMs = 180000, allowTools = [] } = {}) {
  if (!prompt) throw new Error('complete needs a prompt');
  const p = providerOf(provider);
  let bin = (await resolveBin(provider)) || process.env[p.binEnv] || p.cli;
  if (!bin) throw new Error(`${provider} CLI not found on this PC`);
  const fs = require('fs');
  const tmp = path.join(os.tmpdir(), `bouchhub-complete-${provider}-${Date.now()}.txt`);
  fs.writeFileSync(tmp, prompt, 'utf8');
  // Print-mode flags plus the bypass that keeps it non-interactive: -p / exec /
  // stdin per provider, and the permission-skip flag so a trust or onboarding
  // dialog can never make it hang. No --verbose — that only adds noise the
  // reply parser has to wade through.
  const args = [p.subcmd, p.pipeFlag, BYPASS[provider]].filter(Boolean);
  // Only the claude family takes --allowedTools; for the others the prompt has
  // to carry the content itself, so silently ignoring the hint is correct.
  if (allowTools.length && p.cli === 'claude') args.push('--allowedTools', allowTools.join(','));
  try {
    let r = await run(bin, args, { timeoutMs, env: providerEnv(provider), stdinFile: tmp });
    // A cached path that no longer launches (stale npm .cmd after a native
    // reinstall) would fail every call forever. Drop it, search again, and if a
    // different install turns up, run that one — the agent heals itself onto the
    // CLI that is actually on the box without needing a restart.
    if (looksLikeMissingBinary(r)) {
      forgetBin(provider);
      const fresh = (await resolveBin(provider)) || process.env[p.binEnv] || p.cli;
      if (fresh && fresh !== bin) {
        bin = fresh;
        r = await run(bin, args, { timeoutMs, env: providerEnv(provider), stdinFile: tmp });
      }
    }
    const text = (r.out || '').trim();
    // A timeout has no exit code and no stderr, so it used to surface as
    // "completion failed (code null): " — which says nothing about the one
    // thing that actually happened. A CLI that produces nothing for minutes is
    // almost always sitting at an interactive prompt.
    if (!text && r.timedOut) {
      throw new Error(`${provider} produced nothing in ${Math.round(timeoutMs / 1000)}s — it is most likely waiting at a prompt (login or onboarding). Run it by hand once to clear it.`);
    }
    if (!text && r.code !== 0) throw new Error(`${provider} completion failed (code ${r.code}): ${(r.err || '').slice(0, 200)}`);
    // The CLI prints "Failed to authenticate: OAuth session expired" to STDOUT
    // and exits 1. Returning that as `text` makes it look like a model reply —
    // callers then fail to parse it and blame themselves. Say what it is.
    const authProblem = authFailure(`${text}\n${r.err || ''}`);
    if (authProblem) throw new Error(`${provider} is not logged in: ${authProblem}`);
    return { provider, text, code: r.code, authOk: true };
  } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
}

// Launch an autonomous session for `provider`, hidden in the background, teeing
// output to the provider's log. Auto-accepts permissions when asked.
function work({ provider = 'claude', prompt, cwd, autoAccept = true, model } = {}) {
  if (!prompt) throw new Error('work needs a prompt');
  if (!PROVIDERS[provider]) throw new Error(`unknown provider: ${provider}`);
  const fs = require('fs');
  const LOG = logPathFor(provider);
  const p = providerOf(provider);

  // Per-provider single-session lock.
  const busy = workBusy(provider);
  if (busy) {
    try { fs.appendFileSync(LOG, `\n[agent] a ${provider} session is already running (pid ${busy.pid}, ${busy.ageMin}m in) — skipping to avoid two sessions in one git tree.\n`); } catch (_) {}
    return { launched: false, busy: true, provider, pid: busy.pid, ageMin: busy.ageMin };
  }

  const workDir = cwd
    ? (path.isAbsolute(cwd) ? cwd : path.join(os.homedir(), cwd))
    : workFolderFor(provider);

  // No session starts unless the approval list's hook is present and working.
  if (autoAccept && p.cli === 'claude') {
    const t = policySelfTest();
    if (!t.ok) {
      try { fs.appendFileSync(LOG, `\n[agent] NOT starting ${provider}: the approval-list hook failed its self-test (${JSON.stringify(t)}).\n`); } catch (_) {}
      return { launched: false, provider, error: 'approval-list hook failed its self-test' };
    }
  }
  // Codex's sandbox can't write .git, so it doesn't commit; the launcher does,
  // after it finishes (and pushes only when the hand-off asked for a push).
  const codexGit = autoAccept && provider === 'codex';
  const wantsPush = codexGit && /git push/i.test(prompt);
  const fullPrompt = codexGit
    ? `${prompt}\n\nNOTE FROM THE LAUNCHER: your sandbox can't write .git, so don't run git add, commit, rebase or push. When you finish, put a one-line commit message in a file named .agent-commit-msg in the work folder; the launcher commits your changes${wantsPush ? ', rebases on origin/main and pushes' : ''} for you. Run the tests yourself before you finish.\n`
    : prompt;

  const flags = providerFlags(provider, autoAccept, model);
  const promptFile = path.join(os.tmpdir(), `bouchhub-handoff-${provider}-${Date.now()}.txt`);
  fs.writeFileSync(promptFile, fullPrompt, 'utf8');
  try { fs.appendFileSync(LOG, `\n===== BouchHub ${provider} session started (${new Date().toISOString()}) =====\n`); } catch (_) {}

  const bin = _bins[provider] || process.env[p.binEnv] || p.cli;
  // Pin this session to its org's config dir (multi-org Claude). No-op when unset.
  const cfgDir = configDirFor(provider);
  const cfgLine = cfgDir ? `$env:CLAUDE_CONFIG_DIR='${cfgDir.replace(/'/g, "''")}'` : null;
  // The same env complete() gets: no API key (subscription only) and who is
  // asking, for the approval list. This used to be missing on Windows.
  const envLines = Object.entries({ ...providerEnv(provider), AI_WORKDIR: workDir })
    .filter(([k]) => k !== 'CLAUDE_CONFIG_DIR')
    .map(([k, v]) => `$env:${k}='${String(v).replace(/'/g, "''")}'`);
  const commitLines = codexGit ? [
    `if (Test-Path -LiteralPath '.git') {`,
    `$m = 'codex: work from the hub'; if (Test-Path '.agent-commit-msg') { $m = (Get-Content -Raw '.agent-commit-msg').Trim(); Remove-Item '.agent-commit-msg' }`,
    `git add -A; git diff --cached --quiet; if ($LASTEXITCODE -ne 0) { git commit -q -m $m; Write-Output "[launcher] committed: $m" }`,
    wantsPush ? `git fetch -q origin main; git rebase origin/main; if ($LASTEXITCODE -eq 0) { git push -q origin HEAD:main; Write-Output "[launcher] pushed (exit $LASTEXITCODE)" } else { git rebase --abort; Write-Output '[launcher] rebase conflict: commit left unpushed for the lead' }` : '',
    `}`,
  ].filter(Boolean).join(' ') : null;

  if (process.platform === 'win32') {
    const pf = promptFile.replace(/'/g, "''");
    // ALWAYS pipe the prompt file into the CLI's stdin. Passing it as an
    // argument through a .cmd shim truncates at the first blank line (cmd.exe),
    // which silently dropped everything after the handoff's opening paragraph —
    // including the assigned item. Stdin delivers the prompt byte-for-byte.
    const pipeExpr = ['Get-Content', '-Raw', `'${pf}'`, '|', '&', bin, p.subcmd, flags, p.pipeFlag, '2>&1'].filter(Boolean).join(' ');
    // No quotes in the echoed line: it sits inside a double-quoted string.
    const display = ['(stdin) &', bin, p.subcmd, flags, p.pipeFlag].filter(Boolean).join(' ').replace(/"/g, '');
    const psInner = [
      `$ErrorActionPreference='Continue'`,
      cfgLine,
      ...envLines,
      `Set-Location -LiteralPath '${workDir.replace(/'/g, "''")}'`,
      `Write-Output "[launcher] running: ${display}"`,
      pipeExpr,
      `Write-Output "[launcher] ${provider} exited with code $LASTEXITCODE"`,
      commitLines,
    ].filter(Boolean).join('; ');
    // Full path to PowerShell (a background agent's PATH may not include it), and
    // NEVER detached (a detached PowerShell here starts, exits 0, runs nothing).
    const winDir = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const psFull = path.join(winDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    let psExe = 'powershell.exe';
    try { if (fs.existsSync(psFull)) psExe = psFull; } catch (_) {}
    try {
      fs.appendFileSync(LOG,
        `[agent] provider: ${provider}\n` +
        `[agent] resolved bin: ${bin}\n` +
        `[agent] powershell: ${psExe}\n` +
        `[agent] work dir: ${workDir}\n` +
        `[agent] spawning powershell to run ${provider}…\n`);
    } catch (_) {}
    let logFd = null;
    try { logFd = fs.openSync(LOG, 'a'); } catch (_) {}
    const child = spawn(psExe, ['-NoProfile', '-NonInteractive', '-Command', psInner],
      { stdio: ['ignore', logFd || 'ignore', logFd || 'ignore'], windowsHide: true });
    child.on('error', (e) => { try { fs.appendFileSync(LOG, `[agent] FAILED to spawn powershell: ${e.message}\n`); } catch (_) {} });
    child.on('spawn', () => {
      try { fs.appendFileSync(LOG, `[agent] powershell started (pid ${child.pid}).\n`); } catch (_) {}
      if (logFd != null) { try { fs.closeSync(logFd); } catch (_) {} }
    });
    _locks[provider] = { child, startedAt: Date.now(), pid: child.pid };
    child.on('exit', () => { if (_locks[provider] && _locks[provider].child === child) _locks[provider] = null; });
    child.unref();
    return { launched: true, provider, workDir, promptFile, logPath: LOG };
  }

  // Non-Windows dev fallback — same stdin delivery as Windows.
  const shRun = `cat '${promptFile}' | ${[bin, p.subcmd, flags, p.pipeFlag].filter(Boolean).join(' ')}`;
  const child = spawn('sh', ['-c', `cd '${workDir}' && ${shRun} 2>&1 | tee -a '${LOG}'`],
    { detached: true, stdio: 'ignore', env: { ...process.env, ...providerEnv(provider), AI_WORKDIR: workDir } });
  _locks[provider] = { child, startedAt: Date.now(), pid: child.pid };
  child.on('exit', () => { if (_locks[provider] && _locks[provider].child === child) _locks[provider] = null; });
  child.unref();
  return { launched: true, provider, workDir, promptFile, logPath: LOG };
}

// Pre-flight: is the provider's CLI + its work folder ready?
async function preflight(provider = 'claude') {
  const fs = require('fs');
  const folder = workFolderFor(provider);
  const workFolderExists = fs.existsSync(folder);
  const workFolderIsRepo = workFolderExists && fs.existsSync(path.join(folder, '.git'));
  let hasClaude = false, claudeVersion = null;
  const bin = await resolveBin(provider);
  if (bin) {
    try {
      const r = await run(bin, ['--version'], { timeoutMs: 15000 });
      const v = `${r.out}`.trim().split('\n')[0];
      if (r.code === 0 && /\d/.test(v)) { hasClaude = true; claudeVersion = v; }
      else if (/[\\/]/.test(bin.replace(/"/g, ''))) { hasClaude = true; claudeVersion = 'installed (version check quiet)'; }
    } catch (_) {}
  }
  return {
    provider,
    hasClaude, claudeVersion, claudeBin: bin || null, claudeSearch: _search[provider] || [],
    workFolder: folder, workFolderExists, workFolderIsRepo, logPath: logPathFor(provider),
  };
}

function consoleTail(arg, maybeLines) {
  // Back-compat: consoleTail(lines) → claude; new: consoleTail(provider, lines).
  let provider = 'claude', lines = 250;
  if (typeof arg === 'string') { provider = arg; if (maybeLines != null) lines = maybeLines; }
  else if (arg != null) lines = arg;
  const fs = require('fs');
  const LOG = logPathFor(provider);
  try {
    if (!fs.existsSync(LOG)) return { provider, lines: [], note: 'No session output yet.' };
    const all = fs.readFileSync(LOG, 'utf8').split(/\r?\n/);
    return { provider, lines: all.slice(-Math.max(1, Math.min(lines, 1000))) };
  } catch (e) { return { provider, lines: [], note: e.message }; }
}


// ── Voice: streamed `claude -p` with the hub's tools over MCP ────────────────
// The hub's voice assistant asks questions here. Unlike complete(), the reply
// is streamed: the CLI's --output-format stream-json lines go straight to the
// HTTP response as they appear, so the hub can hand each finished sentence to
// the TTS while the rest is still being written. Hub tools reach the CLI over
// MCP (an http server on the hub, config written to a temp file), the spoken
// style comes from a system prompt file, and a session id can be resumed for
// follow-up questions. Runs on the subscription like everything else here
// (providerEnv blanks any API key).
//
// A voice question must never queue behind a running autopilot session, so
// it has its own small concurrency cap instead of the work() lock.
const VOICE_MAX_CONCURRENT = 2;
const _voiceRuns = {}; // provider → running count
const VOICE_DEFAULT_TOOLS = ['mcp__bouch__*', 'WebSearch'];

// The hub writes its MCP url as http://127.0.0.1:<port>/… — right when this
// agent runs on the hub's PC, wrong when it runs elsewhere (the CLI would
// knock on its own localhost and get no tools). We reach the hub at HUB_URL,
// so a loopback host is re-based onto HUB_URL's host when the hub is not this
// machine; the path (with the session token) and the port of the hub stay.
function ownAddresses() {
  const set = new Set(['127.0.0.1', '::1', 'localhost']);
  try { for (const list of Object.values(os.networkInterfaces())) for (const n of list || []) if (n && n.address) set.add(String(n.address).replace(/%.*$/, '')); } catch (_) {}
  return set;
}
function mcpUrlFor(mcpUrl, hubUrl = process.env.HUB_URL, own = ownAddresses()) {
  if (!mcpUrl || !hubUrl) return mcpUrl;
  let m, h;
  try { m = new URL(mcpUrl); h = new URL(hubUrl); } catch (_) { return mcpUrl; }
  const loop = ['127.0.0.1', '::1', '[::1]', 'localhost'];
  if (!loop.includes(m.hostname)) return mcpUrl;                 // the hub already gave a reachable host
  const hubHost = h.hostname.replace(/^\[|\]$/g, '');
  if (loop.includes(h.hostname) || own.has(hubHost)) return mcpUrl;  // the hub is this machine
  m.hostname = h.hostname;
  if (h.port) m.port = h.port;                                    // the hub's real port (a reverse proxy may differ from 3000)
  else if (h.protocol === 'https:') m.port = '';
  m.protocol = h.protocol;
  return m.toString();
}

function voiceWorkFolder() {
  // A stable, empty project folder: `--resume` finds sessions per cwd, and a
  // real project's CLAUDE.md/hooks must not leak into a spoken reply.
  const dir = process.env.VOICE_WORK_FOLDER || path.join(os.homedir(), 'Downloads', 'BouchHub-Voice');
  try { require('fs').mkdirSync(dir, { recursive: true }); } catch (_) {}
  return dir;
}

// Double quotes survive both cmd.exe and sh, and keep `mcp__bouch__*` from
// being globbed on POSIX. Values are restricted so a quote can never escape.
function q(v) { return `"${String(v).replace(/["\r\n]/g, '')}"`; }

function buildVoiceArgs({ provider = 'claude', model, mcpPath, systemPromptPath, allowedTools = VOICE_DEFAULT_TOOLS, resumeSessionId } = {}) {
  const p = providerOf(provider);
  const args = [p.subcmd, '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
  const mf = modelFlag(provider, model);
  if (mf) args.push(mf);
  if (mcpPath) args.push('--mcp-config', q(mcpPath), '--strict-mcp-config');
  const tools = (Array.isArray(allowedTools) ? allowedTools : VOICE_DEFAULT_TOOLS).filter(t => /^[A-Za-z0-9_*:.-]+$/.test(String(t)));
  if (tools.length) args.push('--allowedTools', ...tools.map(q));
  if (systemPromptPath) args.push('--append-system-prompt-file', q(systemPromptPath));
  if (resumeSessionId && /^[A-Za-z0-9-]+$/.test(String(resumeSessionId))) args.push('--resume', String(resumeSessionId));
  if (VOICE_BYPASS[provider]) args.push(VOICE_BYPASS[provider]);
  return args.filter(Boolean);
}

// Streams NDJSON to `res` (an http.ServerResponse or anything with
// writeHead/write/end/on). Resolves when the child is done.
async function voice({ provider = 'claude', prompt, model, systemPrompt = '', mcpUrl, mcpToken, allowedTools, resumeSessionId, timeoutMs = 30000, bin } = {}, res) {
  if (!prompt) throw new Error('voice needs a prompt');
  const fs = require('fs');
  const p = providerOf(provider);
  const exe = bin || (await resolveBin(provider)) || process.env[p.binEnv] || p.cli;
  if (!exe) throw new Error(`${provider} CLI not found on this PC`);
  if ((_voiceRuns[provider] || 0) >= VOICE_MAX_CONCURRENT) throw new Error(`${provider} is already answering ${VOICE_MAX_CONCURRENT} voice questions`);

  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const promptFile = path.join(os.tmpdir(), `bouchhub-voice-prompt-${stamp}.txt`);
  const sysFile = systemPrompt ? path.join(os.tmpdir(), `bouchhub-voice-system-${stamp}.md`) : null;
  const mcpFile = mcpUrl ? path.join(os.tmpdir(), `bouchhub-voice-mcp-${stamp}.json`) : null;
  fs.writeFileSync(promptFile, String(prompt), 'utf8');
  if (sysFile) fs.writeFileSync(sysFile, String(systemPrompt), 'utf8');
  if (mcpFile) fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { bouch: { type: 'http', url: mcpUrlFor(mcpUrl), headers: mcpToken ? { 'x-voice-mcp-token': mcpToken } : {} } } }), 'utf8');

  const args = buildVoiceArgs({ provider, model, mcpPath: mcpFile, systemPromptPath: sysFile, allowedTools, resumeSessionId });
  _voiceRuns[provider] = (_voiceRuns[provider] || 0) + 1;

  let inFd = null;
  try { inFd = fs.openSync(promptFile, 'r'); } catch (_) {}
  const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch (_) {} };
  const cleanup = () => {
    if (inFd != null) { try { fs.closeSync(inFd); } catch (_) {} inFd = null; }
    for (const f of [promptFile, sysFile, mcpFile]) if (f) { try { fs.unlinkSync(f); } catch (_) {} }
  };

  return new Promise((resolve) => {
    let stderr = '', buf = '', timedOut = false, finished = false;
    const child = spawn(exe, args, {
      cwd: voiceWorkFolder(), shell: true, windowsHide: true,
      detached: process.platform !== 'win32',
      env: { ...process.env, ...providerEnv(provider) },
      stdio: [inFd == null ? 'ignore' : inFd, 'pipe', 'pipe'],
    });
    const finish = (code, err) => {
      if (finished) return;
      finished = true;
      clearTimeout(killer);
      _voiceRuns[provider] = Math.max(0, (_voiceRuns[provider] || 1) - 1);
      cleanup();
      if (buf.trim()) forwardLine(buf);
      send({ type: 'agent_done', code, timedOut, stderr: (err || stderr).slice(-400) });
      try { res.end(); } catch (_) {}
      resolve({ code, timedOut });
    };
    const forwardLine = (line) => {
      const t = line.replace(/\r$/, '');
      if (!t.trim()) return;
      try { JSON.parse(t); res.write(t + '\n'); }
      catch (_) { send({ type: 'raw', line: t.slice(0, 2000) }); }
    };
    const killer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    try { res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' }); } catch (_) {}
    // The hub hangs up on barge-in or its own timeout: stop the CLI too.
    if (typeof res.on === 'function') res.on('close', () => { if (!finished) { killTree(child); } });
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { forwardLine(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    });
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 8000) stderr = stderr.slice(-4000); });
    child.on('close', (code) => finish(code));
    child.on('error', (e) => finish(-1, e.message));
  });
}

// ── Alex's lead ──────────────────────────────────────────────────────────────
// The hub's lead service runs its Claude sessions here: one at a time, in the
// background, under the approval list, with only Roblox Studio's MCP server
// (or none) — never the account's other connectors. The hub starts a run, polls
// it, and can stop everything at once ("pause"): the lead's run, every
// handoff.py worker and the Codex sessions they started.
const LEAD_MCP = path.join(__dirname, 'lead-mcp.json');
const _leadRuns = {}; // id → { child, state, out, err, startedAt, endedAt, result }

function leadMcpConfig() {
  const fs = require('fs');
  const bat = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Roblox', 'mcp.bat');
  if (!fs.existsSync(bat)) return null;
  const want = JSON.stringify({ mcpServers: { 'roblox-studio': { command: bat, args: ['--stdio'] } } }, null, 1);
  let have = null;
  try { have = fs.readFileSync(LEAD_MCP, 'utf8'); } catch (_) {}
  if (have !== want) fs.writeFileSync(LEAD_MCP, want);
  return LEAD_MCP;
}

function leadBusy() {
  return Object.entries(_leadRuns).find(([, r]) => r.state === 'running') || null;
}

// The last JSON object `claude -p --output-format json` printed.
function parseLeadOutput(out) {
  const lines = String(out || '').trim().split(/\r?\n/).reverse();
  for (const l of lines) {
    const s = l.trim();
    if (!s.startsWith('{')) continue;
    try { return JSON.parse(s); } catch (_) {}
  }
  try { return JSON.parse(String(out).trim()); } catch (_) { return null; }
}

async function leadStart({ prompt, resume, cwd, role = 'lead', job, studio = true, model, timeoutMs = 30 * 60 * 1000, token } = {}) {
  if (!prompt) throw new Error('leadStart needs a prompt');
  const busy = leadBusy();
  if (busy) return { started: false, busy: true, id: busy[0] };
  const t = policySelfTest();
  if (!t.ok) return { started: false, error: `approval-list hook failed its self-test (${JSON.stringify(t)})` };
  const fs = require('fs');
  const workDir = cwd || path.join(os.homedir(), 'bouch-projects');
  const p = providerOf('alexlead');
  const bin = (await resolveBin('alexlead')) || (await resolveBin('claude')) || process.env[p.binEnv] || 'claude';
  const mcp = studio && role === 'lead' ? leadMcpConfig() : null;
  const clean = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '');
  const args = ['-p', '--output-format', 'json', POLICY_FLAGS, '--strict-mcp-config'];
  if (mcp) args.push('--mcp-config', `"${mcp}"`);
  if (resume) args.push('--resume', clean(resume));
  if (model) args.push('--model', clean(model));
  const id = 'L' + Date.now().toString(36);
  const promptFile = path.join(os.tmpdir(), `bouchhub-lead-${id}.txt`);
  fs.writeFileSync(promptFile, prompt, 'utf8');
  const inFd = fs.openSync(promptFile, 'r');
  const child = spawn(bin, args, {
    cwd: workDir, shell: true, windowsHide: true, detached: process.platform !== 'win32',
    // LEAD_TOOL_TOKEN: this run's key to the hub's tools (the two Autos), from
    // the hub; only lead runs get one.
    env: { ...process.env, ...providerEnv('alexlead'), AI_ROLE: role, AI_WORKDIR: workDir, AI_JOB: job || '', LEAD_TOOL_TOKEN: role === 'lead' && token ? String(token).replace(/[^a-f0-9]/gi, '') : '' },
    stdio: [inFd, 'pipe', 'pipe'],
  });
  const run = { child, state: 'running', out: '', err: '', startedAt: Date.now(), role, resume: resume || null };
  _leadRuns[id] = run;
  child.stdout.on('data', d => { run.out += d; });
  child.stderr.on('data', d => { run.err += d; });
  const killer = setTimeout(() => { run.timedOut = true; killTree(child); }, timeoutMs);
  const done = (code) => {
    clearTimeout(killer);
    try { fs.closeSync(inFd); } catch (_) {}
    try { fs.unlinkSync(promptFile); } catch (_) {}
    if (run.state !== 'running') return;
    const j = parseLeadOutput(run.out);
    run.endedAt = Date.now();
    run.code = code;
    run.result = j ? { text: j.result || '', sessionId: j.session_id || null, isError: !!j.is_error, turns: j.num_turns || null, usage: j.usage || null, subtype: j.subtype || null } : null;
    run.state = run.stopped ? 'stopped' : run.result && !run.result.isError ? 'done' : 'failed';
    if (!run.result) run.error = run.timedOut ? `no answer in ${Math.round(timeoutMs / 60000)} min` : (authFailure(run.out + run.err) || (run.err || run.out).slice(-400) || `exit ${code}`);
  };
  child.on('close', done);
  child.on('error', (e) => { run.err += e.message; done(-1); });
  // Forget finished runs after a day.
  for (const [k, r] of Object.entries(_leadRuns)) if (r.endedAt && Date.now() - r.endedAt > 24 * 3600 * 1000) delete _leadRuns[k];
  return { started: true, id };
}

function leadStatus(id) {
  const r = _leadRuns[id];
  if (!r) return { id, state: 'unknown' };
  return { id, state: r.state, role: r.role, startedAt: r.startedAt, endedAt: r.endedAt || null, result: r.result || null, error: r.error || null };
}

// Stop the lead's run(s), every handoff.py worker and the Codex they started.
async function leadStop() {
  const stopped = [];
  for (const [id, r] of Object.entries(_leadRuns)) {
    if (r.state === 'running') { r.stopped = true; killTree(r.child); r.state = 'stopped'; r.endedAt = Date.now(); stopped.push(id); }
  }
  const workers = [];
  if (process.platform === 'win32') {
    const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'handoff\\.py.+_run' } | ForEach-Object { $_.ProcessId }`;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `"${ps}"`], { timeoutMs: 20000 });
    for (const pid of String(r.out).split(/\s+/).filter(x => /^\d+$/.test(x))) {
      await run('taskkill', ['/pid', pid, '/t', '/f'], { timeoutMs: 10000 });
      workers.push(Number(pid));
    }
  } else {
    const r = await run('pgrep', ['-f', 'handoff.py.*_run'], { timeoutMs: 10000 });
    for (const pid of String(r.out).split(/\s+/).filter(x => /^\d+$/.test(x))) {
      try { process.kill(-Number(pid), 'SIGKILL'); } catch (_) { try { process.kill(Number(pid), 'SIGKILL'); } catch (_) {} }
      workers.push(Number(pid));
    }
  }
  return { stopped, workers };
}

module.exports = {
  status, work, complete, parseUsage, parseLimit, preflight, consoleTail,
  resolveBin, resolveClaude, PROVIDERS, logPathFor, workFolderFor, LOG_PATH,
  voice, buildVoiceArgs, voiceWorkFolder, mcpUrlFor, VOICE_DEFAULT_TOOLS,
  leadStart, leadStatus, leadStop, policySelfTest, ensurePolicySettings, POLICY_FLAGS,
  authFailure, binGone, looksLikeMissingBinary, forgetBin, _bins, _run: run, _killTree: killTree, _modelFlag: modelFlag, _modelOptFor: modelOptFor, _providerFlags: providerFlags, _parseLeadOutput: parseLeadOutput,
};
