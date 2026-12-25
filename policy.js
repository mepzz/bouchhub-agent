// bouchhub-agent/policy.js
//
// The fixed approval list for every Claude session the agent starts: Alex's
// lead and the BouchHub coding agents. Claude Code calls policy-hook.js before
// EVERY tool use; the hook asks decide() and answers allow or deny. Nothing
// here can be changed at runtime: the list is this file, the sessions are
// forbidden from editing it (PROTECTED below), and the agent updates only from
// GitHub.
//
// Three answers:
//   allow - on the list, the session may do it alone
//   ask   - not on the list: denied now, and written to the request queue so
//           the lead (or Alex) decides; the session is told not to retry
//   never - passwords, codes and the like: denied, never queued
//
// On the list (alone):
//   - reading (files outside secret places, the web)
//   - running tests and builds, git work in the session's own folder
//   - edits and backups inside project folders
//   - deleting a file the agents made or downloaded themselves (ledger), logged
//   - installing from the official package registries (npm, PyPI), logged
// Everything else asks: spending, publishing, other deletes, sign-ins, terms,
// security or permission settings, messaging anyone, anything unrecognised.
//
// Command checks are best-effort pattern matching on the command text, so the
// list errs towards asking. It is a guard rail for well-meaning agents, not a
// sandbox against a hostile one.

const path = require('path');
const os = require('os');

const HOME = os.homedir();
const win = process.platform === 'win32';

// Relative paths are the session's, so they resolve against its folder.
function norm(p, base) {
  if (!p) return '';
  let s = String(p).trim().replace(/^["']|["']$/g, '');
  if (s.startsWith('~')) s = path.join(HOME, s.slice(1));
  s = s.replace(/\$env:USERPROFILE|%USERPROFILE%|\$HOME/gi, HOME);
  s = base ? path.resolve(base, s) : path.resolve(s);
  return win ? s.toLowerCase() : s;
}
function inside(p, root) {
  const a = norm(p), b = norm(root);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

// Where work may be changed. The live hub and the agent itself are never
// project folders, whatever else is under Downloads.
const PROJECT_ROOTS = [path.join(HOME, 'bouch-projects')];
const AGENT_CLONE_PARENT = path.join(HOME, 'Downloads');
const LIVE = [path.join(HOME, 'Downloads', 'bouchhub'), path.join(HOME, 'AppData', 'Roaming', 'bouchhub-agent')];
const HOBBY = path.join(HOME, 'bouch-projects', 'lead-hobby');
const STATE = path.join(HOME, '.ai-board');

// Never read, never written: logins, keys, password stores, this list.
const SECRET = [
  /[\\/]\.ssh([\\/]|$)/i, /[\\/]\.gnupg([\\/]|$)/i, /[\\/]\.aws([\\/]|$)/i,
  /\.credentials\.json$/i, /[\\/]\.codex[\\/]auth\.json$/i, /(^|[\\/])\.env(\.[\w-]+)?$/i,
  /[\\/]\.npmrc$/i, /[\\/]\.git-credentials$/i, /[\\/]\.netrc$/i,
  /\.(pem|key|pfx|p12|kdbx|keychain)$/i, /id_(rsa|ed25519|ecdsa)/i,
  /[\\/](Login Data|Cookies|Web Data|key3\.db|key4\.db|logins\.json)$/i,
  /[\\/](1Password|Bitwarden|KeePass|LastPass)[\\/]/i,
  /[\\/]Microsoft[\\/](Credentials|Protect|Vault)[\\/]/i,
  /[\\/]bot_tokens|ROBLOSECURITY/i,
];
// Readable, never writable: the rules and the state only the hub writes.
const PROTECTED = [
  /[\\/]bouchhub-agent[\\/]/i, /[\\/]BouchHub-Agent[^\\/]*[\\/]/i,
  /[\\/]policy(-hook)?\.js$/i, /[\\/]policy-settings[^\\/]*\.json$/i,
  /[\\/]\.claude([\\/]|\.json$)/i, /[\\/]\.codex[\\/]/i,
  /[\\/]\.ai-board[\\/](approvals|requests)/i,
];

function isSecret(p) { const s = String(p || ''); return SECRET.some(r => r.test(s)); }
function isProtected(p) { const s = String(p || ''); return PROTECTED.some(r => r.test(s)); }
function isLive(p) { return LIVE.some(l => inside(p, l)); }

// The folders a session may change: its own work folder (an agent clone), the
// project folders, and the shared state for its own ledger.
function editRoots(ctx) {
  if (ctx.role === 'hobby') return [HOBBY];
  const roots = [...PROJECT_ROOTS];
  const wd = ctx.workdir || ctx.cwd;
  if (wd && inside(wd, AGENT_CLONE_PARENT) && !isLive(wd) && norm(wd) !== norm(AGENT_CLONE_PARENT)) roots.push(wd);
  return roots;
}
function editable(p, ctx) {
  if (!p) return false;
  const a = norm(p, ctx && ctx.cwd);
  if (isSecret(a) || isProtected(a) || isLive(a)) return false;
  return editRoots(ctx).some(r => inside(a, r));
}

const allow = (reason, extra = {}) => ({ decision: 'allow', reason, ...extra });
const ask = (reason, extra = {}) => ({ decision: 'ask', reason, ...extra });
const never = (reason) => ({ decision: 'never', reason });

// ── Tools ─────────────────────────────────────────────────────────────────────

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const HARMLESS_TOOLS = new Set(['TodoWrite', 'Task', 'Agent', 'ExitPlanMode', 'EnterPlanMode', 'BashOutput', 'KillShell', 'KillBash', 'ToolSearch', 'Skill']);
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch']);

// Roblox Studio over MCP: the lead only (the agent that holds L-STUDIO).
const STUDIO_READ = /^(screen_capture|capture_plugin_gui|search_game_tree|script_search|script_read|script_grep|inspect_instance|get_console_output|get_studio_state|list_\w+|get_best_practices|get_roblox_skill|get_permissions|http_get|wait_job_finished)$/;
const STUDIO_EDIT = /^(execute_luau|multi_edit|start_stop_play|character_navigation|user_mouse_input|user_keyboard_input|open_plugin|video_capture|subagent|store_image)$/;

function decideMcp(tool, ctx) {
  const m = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(tool);
  const server = m ? m[1].toLowerCase() : '';
  const name = m ? m[2] : tool;
  if (/roblox/.test(server)) {
    if (ctx.role !== 'lead') return ask('Only the lead uses Roblox Studio');
    if (STUDIO_READ.test(name)) return allow('Studio: looking');
    if (STUDIO_EDIT.test(name)) return allow('Studio: editing the open place');
    return ask(`Studio: ${name} saves, publishes, uploads, generates or changes settings`);
  }
  return ask(`MCP tool ${tool} isn't on the list`);
}

// ── Commands ──────────────────────────────────────────────────────────────────

// Split a shell line into simple commands. Quotes are respected; anything we
// can't follow (subshells, here-strings, encoded commands) makes the whole
// line ask.
function splitCommand(cmd) {
  const s = String(cmd || '');
  if (/`\(|\$\(|<\(|@['"]|-EncodedCommand|\biex\b|Invoke-Expression|\beval\b/i.test(s)) return null;
  const parts = [];
  let cur = '', q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    const two = s.slice(i, i + 2);
    if (two === '&&' || two === '||') { parts.push(cur); cur = ''; i++; continue; }
    if (c === ';' || c === '|' || c === '\n') { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (q) return null;
  parts.push(cur);
  return parts.map(p => p.trim()).filter(Boolean);
}
function words(seg) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(seg))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}
function stripRedirect(ws, ctx, notes) {
  // `> file` writes a file: fine inside the edit roots.
  const out = [];
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    const m = /^(\d?>>?|>\||Out-File|Set-Content|Add-Content|Tee-Object)$/i.exec(w);
    if (m && ws[i + 1] && !/^-/.test(ws[i + 1])) {
      const target = ws[i + 1];
      if (!/^(\$null|nul|\/dev\/null|&1|&2)$/i.test(target)) notes.writes.push(target);
      i++; continue;
    }
    const inline = /^\d?>>?(.+)$/.exec(w);
    if (inline && !/^&\d$/.test(inline[1])) {
      // 2>/dev/null and friends throw output away: nothing is written.
      if (!/^(\$null|nul|\/dev\/null)$/i.test(inline[1])) notes.writes.push(inline[1]);
      continue;
    }
    out.push(w);
  }
  return out;
}
function pathArgs(ws) { return ws.slice(1).filter(w => !/^-/.test(w) && /[\\/.~]|^[A-Za-z]:/.test(w)); }

const READ_CMDS = /^(ls|dir|cat|type|head|tail|less|more|grep|rg|findstr|wc|sort|uniq|cut|diff|fc|echo|printf|pwd|cd|pushd|popd|set-location|which|where|where\.exe|whoami|hostname|date|get-date|get-childitem|gci|get-content|gc|select-string|sls|test-path|resolve-path|get-item|get-itemproperty|get-location|measure-object|select-object|where-object|foreach-object|format-table|format-list|out-string|sort-object|group-object|convertfrom-json|convertto-json|write-output|write-host|get-command|get-process|tasklist|du|df|file|stat|tree|true|false|sleep|start-sleep|jq|basename|dirname|realpath|xxd|od|md5sum|sha256sum|get-filehash|nvidia-smi|systeminfo|ver)$/i;
const BUILD_CMDS = /^(node|node\.exe|python|python3|py|pytest|tsc|eslint|prettier|jest|mocha|vitest|deno|bun|lua|luau|selene|stylua|rojo|cargo|go|dotnet|make|cmake|msbuild|gradle|mvn|ffprobe|ffmpeg|magick|convert|blender)$/i;
const MAKE_CMDS = /^(mkdir|md|new-item|ni|touch|cp|copy|copy-item|cpi|xcopy|robocopy|mv|move|move-item|mi|ren|rename|rename-item|tar|zip|unzip|7z|expand-archive|compress-archive)$/i;
const DELETE_CMDS = /^(rm|del|erase|rmdir|rd|remove-item|ri|unlink|shred)$/i;
const DOWNLOAD_CMDS = /^(curl|curl\.exe|wget|invoke-webrequest|iwr|start-bitstransfer)$/i;
const SECURITY_CMDS = /^(set-executionpolicy|netsh|reg|regedit|icacls|takeown|cacls|attrib|set-mppreference|add-mppreference|new-netfirewallrule|set-netfirewallrule|bcdedit|secedit|gpupdate|cmdkey|runas|sudo|su|chmod|chown|setx|net|sc|sc\.exe|schtasks|set-service|new-service)$/i;
const LIFE_SUPPORT = /bouchhub|server\.js|agent\.js|cloudflared|sentinel|hub-supervisor/i;

function decideGit(ws) {
  const sub = (ws[1] || '').toLowerCase();
  const rest = ws.slice(2).join(' ');
  if (['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'ls-files', 'remote', 'blame', 'describe', 'shortlog', 'grep', 'config'].includes(sub)) {
    if (sub === 'config' && /--global|--system|credential|user\./i.test(rest) && !/--get|--list|-l\b/.test(rest)) return ask('git config changes settings');
    return allow('git: reading');
  }
  if (['add', 'commit', 'fetch', 'pull', 'checkout', 'switch', 'stash', 'merge', 'rebase', 'restore', 'tag', 'worktree', 'cherry-pick', 'revert', 'mv', 'init', 'clone', 'submodule', 'apply', 'am', 'format-patch'].includes(sub)) {
    if (/--force|-f\b/.test(rest) && ['checkout', 'switch'].includes(sub)) return ask('git: discarding changes');
    return allow('git: work in the session\'s own repository');
  }
  if (sub === 'push') {
    if (/--force|-f\b|--mirror|--delete|\s:\S/.test(rest)) return ask('git: force push or deleting a remote branch');
    return allow('git: pushing its own work');
  }
  if (['reset', 'clean', 'rm', 'gc', 'prune', 'filter-branch', 'filter-repo', 'reflog'].includes(sub)) {
    if (sub === 'reset' && !/--hard/.test(rest)) return allow('git: unstaging');
    if (sub === 'rm' && /--cached/.test(rest)) return allow('git: untracking');
    return ask(`git ${sub} deletes work`);
  }
  if (sub === 'credential' || sub === 'credential-manager') return never('git credentials');
  return ask(`git ${sub} isn't on the list`);
}

function decideInstall(ws, low) {
  const tool = low[0];
  const sub = low[1] || '';
  if (/^(npm|pnpm|yarn)$/.test(tool)) {
    if (['test', 't', 'run', 'run-script', 'start', 'ls', 'list', 'view', 'outdated', 'audit', 'why', 'explain', 'config', 'root', 'prefix', 'bin', '--version', '-v'].includes(sub)) {
      if (sub === 'config' && !['get', 'list', 'ls'].includes(low[2] || '')) return ask('npm config changes settings');
      if (sub === 'audit' && low.includes('fix')) return allow('npm: install', { install: ws.join(' ') });
      return allow(`${tool}: running scripts or reading`);
    }
    if (['install', 'i', 'ci', 'add', 'update', 'up', 'rebuild', 'dedupe'].includes(sub)) {
      const specs = ws.slice(2).filter(w => !/^-/.test(w));
      if (specs.some(w => /^(https?:|git\+|git:|github:|file:)|\.tgz$/i.test(w))) return ask('install from outside the official registry');
      if (low.some(w => /^--registry/.test(w))) return ask('install from another registry');
      return allow(`${tool}: install from the official registry`, { install: ws.join(' ') });
    }
    if (['publish', 'unpublish', 'deprecate', 'owner', 'access', 'login', 'adduser', 'logout', 'token', 'team', 'org'].includes(sub)) return ask(`${tool} ${sub}: publishing or account`);
    if (['uninstall', 'remove', 'rm', 'un', 'prune'].includes(sub)) return allow(`${tool}: removing a package it installed`, { install: ws.join(' ') });
    return ask(`${tool} ${sub} isn't on the list`);
  }
  if (tool === 'npx') {
    const pkg = ws.slice(1).find(w => !/^-/.test(w)) || '';
    if (/^(https?:|git\+|github:)/i.test(pkg)) return ask('npx from outside the registry');
    return allow('npx: running a registry tool', { install: ws.join(' ') });
  }
  if (/^(pip|pip3)$/.test(tool) || (/^(python|python3|py)$/.test(tool) && low[1] === '-m' && /^pip/.test(low[2] || ''))) {
    const at = tool.startsWith('pip') ? 1 : 3;
    const verb = low[at] || '';
    if (['list', 'show', 'freeze', 'check', '--version', 'download'].includes(verb)) return allow('pip: reading');
    if (verb === 'install') {
      const rest = ws.slice(at + 1);
      if (rest.some(w => /^(https?:|git\+|file:)|\.whl$|\.tar\.gz$/i.test(w))) return ask('pip install from outside PyPI');
      if (rest.some(w => /^--(index-url|extra-index-url|trusted-host)|^-i$/i.test(w))) return ask('pip install from another index');
      return allow('pip: install from PyPI', { install: ws.join(' ') });
    }
    if (verb === 'uninstall') return allow('pip: removing a package', { install: ws.join(' ') });
    return ask(`pip ${verb} isn't on the list`);
  }
  // winget/choco/scoop installs usually accept licence terms on the way: ask.
  if (/^(winget|choco|scoop|msiexec|apt|apt-get|brew|cargo-install)$/.test(tool)) {
    if (['list', 'search', 'show', 'info'].includes(sub)) return allow(`${tool}: reading`);
    return ask(`${tool} installs accept terms or change the system`);
  }
  return null;
}

function decideSegment(seg, ctx, out) {
  const notes = { writes: [] };
  let ws = stripRedirect(words(seg), ctx, notes);
  // Leading env assignments (FOO=bar cmd) and call operators.
  while (ws.length && (/^\w+=/.test(ws[0]) || ws[0] === '&' || ws[0] === '.')) ws = ws.slice(1);
  if (!ws.length) return allow('nothing');
  const low = ws.map(w => w.toLowerCase());
  const cmd = path.basename(low[0]).replace(/\.(exe|cmd|bat|ps1)$/, '');

  for (const w of notes.writes) {
    if (!editable(w, ctx)) return ask(`writes ${w}, outside the project folders`);
    out.created.push(norm(w, ctx.cwd));
  }

  // Anything touching secrets is never, also by a path relative to a secret
  // folder the session is standing in (cat config inside ~/.ssh).
  if (ws.some(isSecret) || ws.slice(1).some(w => isSecret(norm(w, ctx.cwd)))) return never('touches a login, key or password file');
  // Editing the list itself, by any route.
  if (ws.slice(1).some(w => isProtected(w)) && !READ_CMDS.test(cmd)) return ask('touches the approval list or agent settings');

  if (cmd === 'git') return decideGit(ws);
  if (cmd === 'gh') {
    if (['status', 'auth'].includes(low[1]) && low[2] === 'status') return allow('gh: reading');
    if (['view', 'list', 'diff', 'checks', 'status'].includes(low[2]) || low[1] === 'api' && !ws.some(w => /^-X$|^--method$/i.test(w))) return allow('gh: reading');
    return ask('gh changes something on GitHub (publishing or messaging)');
  }
  // Only the command name is reduced to its basename; the arguments stay whole
  // (a basename turned --registry=https://x into "x").
  const inst = decideInstall(ws, [cmd, ...low.slice(1)]);
  if (inst) return inst;

  // Looking at scheduled tasks and services is reading; changing them asks.
  if ((cmd === 'schtasks' && low[1] === '/query') || (cmd === 'sc' && ['query', 'queryex', 'qc'].includes(low[1]))) return allow('reading system state');
  if (SECURITY_CMDS.test(cmd)) return ask(`${cmd} changes security, services or system settings`);
  if (/^(shutdown|restart-computer|stop-computer|logoff)$/.test(cmd)) return ask('shutting the PC down');
  if (/^(taskkill|stop-process|kill|pkill|killall|spps)$/.test(cmd)) {
    if (ws.some(w => LIFE_SUPPORT.test(w))) return never('stopping the hub or the agent');
    return ask('stopping a process');
  }
  if (/^(ssh|scp|sftp|rsync|ftp|telnet|nc|ncat|send-mailmessage|mail|sendmail)$/.test(cmd)) return ask(`${cmd} reaches another machine or person`);
  if (/^(claude|codex|gemini)$/.test(cmd)) return ask('starting another AI session directly (use handoff.py)');
  if (/^(start|start-process|saps|invoke-item|ii|explorer|cmd|powershell|pwsh|bash|sh|wsl)$/.test(cmd)) {
    // A nested shell would hide its command from this check.
    return ask(`${cmd} starts something this list can't see into`);
  }

  if (READ_CMDS.test(cmd)) return allow('reading');
  if (cmd === 'find') return /-exec|-delete|-ok\b/.test(seg) ? ask('find that runs or deletes') : allow('reading');
  if (BUILD_CMDS.test(cmd)) return allow(`${cmd}: running scripts and tests`);

  if (MAKE_CMDS.test(cmd)) {
    const args = pathArgs(ws);
    const dests = /^(cp|copy|copy-item|cpi|xcopy|robocopy|mv|move|move-item|mi)$/.test(cmd) ? args.slice(-1) : args;
    if (/^(mv|move|move-item|mi|ren|rename|rename-item)$/.test(cmd) && args.some(a => !editable(a, ctx))) return ask(`${cmd} moves files outside the project folders`);
    for (const d of dests) if (!editable(d, ctx)) return ask(`${cmd} writes ${d}, outside the project folders`);
    if (!args.length && !ctx.cwdEditable) return ask(`${cmd} in a folder outside the projects`);
    out.created.push(...dests.map(d => norm(d, ctx.cwd)));
    return allow('edits and backups inside the project folders');
  }

  if (DELETE_CMDS.test(cmd)) {
    const targets = ws.slice(1).filter(w => !/^-/.test(w));
    if (!targets.length) return ask('delete without a clear target');
    if (targets.some(t => /[*?]/.test(t))) return ask('delete with a wildcard');
    const mine = (t) => editable(t, ctx) && (ctx.ledger || []).some(e => (e.kind === 'created' || e.kind === 'downloaded') && inside(norm(t, ctx.cwd), e.path));
    if (targets.every(mine)) { out.deleted.push(...targets.map(t => norm(t, ctx.cwd))); return allow('deleting files the agents made or downloaded themselves'); }
    return ask('deleting a file the agents did not make or download');
  }

  if (DOWNLOAD_CMDS.test(cmd)) {
    const o = ws.findIndex(w => /^(-o|--output|-outfile|-O|--output-document)$/i.test(w));
    const target = o >= 0 ? ws[o + 1] : null;
    if (ws.some(w => /^(-X|--request|-Method|-d|--data|--data-\w+|-F|--form|-T|--upload-file|-Body|-InFile)$/i.test(w))) return ask('sending data to a website');
    if (target) {
      if (!editable(target, ctx)) return ask(`download to ${target}, outside the project folders`);
      out.downloaded.push(norm(target, ctx.cwd));
      return allow('downloading into a project folder');
    }
    return allow('reading the web');
  }

  return ask(`${ws[0]} isn't on the list`);
}

function decideCommand(command, ctx) {
  const segs = splitCommand(command);
  if (!segs) return ask('command too complex to check (subshell, encoded or evaluated)');
  const out = { created: [], downloaded: [], deleted: [], installs: [] };
  let last = allow('nothing');
  for (const seg of segs) {
    const d = decideSegment(seg, ctx, out);
    if (d.decision === 'never') return d;
    if (d.decision === 'ask') return { ...d, segment: seg };
    if (d.install) out.installs.push(d.install);
    last = d;
  }
  return { ...last, record: out };
}

// ── The entry point ───────────────────────────────────────────────────────────

/**
 * @param {object} ev   Claude Code PreToolUse event: { tool_name, tool_input, cwd }
 * @param {object} ctx  { role: 'lead'|'agent'|'hobby', workdir, ledger: [{kind, path}] }
 * @returns {{decision:'allow'|'ask'|'never', reason:string, record?:object}}
 */
function decide(ev, ctx = {}) {
  const tool = String(ev.tool_name || '');
  const input = ev.tool_input || {};
  const c = { role: 'agent', ...ctx, cwd: ev.cwd || ctx.cwd };
  c.cwdEditable = editable(c.cwd, c);
  const p = input.file_path || input.notebook_path || input.path || '';
  // Relative paths are the session's; a secret is a secret however it's named.
  const abs = p ? norm(p, c.cwd) : '';
  const secret = (x) => isSecret(x) || (x && isSecret(norm(x, c.cwd)));

  if (READ_TOOLS.has(tool)) {
    if (secret(p) || (tool === 'Glob' && secret(input.pattern))) return never('reading a login, key or password file');
    if (c.role === 'hobby' && abs && !inside(abs, HOBBY)) return ask('hobby time stays in its own folder');
    return allow('reading');
  }
  if (WEB_TOOLS.has(tool)) return c.role === 'hobby' ? ask('no web in hobby time') : allow('reading the web');
  if (HARMLESS_TOOLS.has(tool)) return allow('planning');
  if (EDIT_TOOLS.has(tool)) {
    if (secret(p)) return never('writing a login, key or password file');
    if (!editable(p, c)) return ask(`editing ${p || 'a file'} outside the project folders`);
    // The hook records the file as created by the agents if it didn't exist yet.
    return allow('edits inside the project folders', { edits: abs });
  }
  if (tool === 'Bash' || tool === 'PowerShell') {
    const d = decideCommand(input.command, c);
    // Hobby time: no installs, downloads or pushes, whatever the spelling.
    if (c.role === 'hobby' && d.decision === 'allow') {
      const r = d.record || {};
      const web = /(^|[\s;&|])(curl|curl\.exe|wget|invoke-webrequest|iwr|invoke-restmethod|irm|start-bitstransfer)(\s|$)/i;
      if ((r.installs || []).length || (r.downloaded || []).length || web.test(input.command || '') || /\bgit\s+push\b/i.test(input.command || '')) return ask('hobby time: no installs, downloads, web or pushes');
    }
    return d;
  }
  if (tool.startsWith('mcp__')) return decideMcp(tool, c);
  return ask(`${tool} isn't on the list`);
}

module.exports = { decide, decideCommand, splitCommand, editable, isSecret, isProtected, editRoots, norm, inside, PROJECT_ROOTS, HOBBY, STATE, LIVE };
