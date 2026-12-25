// Approval-list contract tests. Commands are only passed to decide(), never run.
// Keep testing after a failure so the lead gets every policy mismatch at once.
const assert = require('assert');
const os = require('os');
const path = require('path');
const { decide } = require('../policy');

const home = os.homedir();
const project = path.join(home, 'bouch-projects', 'policy-tests');
const hobby = path.join(home, 'bouch-projects', 'lead-hobby');
const clone = path.join(home, 'Downloads', 'agent-clone');
const outside = path.join(home, 'Documents', 'policy-tests');
const file = path.join(project, 'output.txt');
const quote = p => `"${p}"`;
const normalized = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
let passed = 0;
let failed = 0;

function test(name, fn) {
  try { fn(); console.log(`  PASS ${name}`); passed++; }
  catch (e) { console.log(`  FAIL ${name}\n${e.message}`); failed++; }
}

function check(name, tool, input, expected, ctx = {}, cwd = project, verify) {
  test(name, () => {
    const event = { tool_name: tool, tool_input: input, cwd };
    const context = { role: 'agent', workdir: project, ...ctx };
    const result = decide(event, context);
    const details = JSON.stringify({ event, ctx: context, expected, returned: result });
    assert.strictEqual(result.decision, expected, details);
    assert.strictEqual(typeof result.reason, 'string', details);
    if (verify) verify(result, details);
  });
}
function command(name, cmd, expected, ctx = {}, cwd = project, verify, tool = 'Bash') {
  check(name, tool, { command: cmd }, expected, ctx, cwd, verify);
}
function recorded(key, values) {
  return (result, details) => {
    assert.ok(result.record, details);
    assert.deepStrictEqual(result.record[key], values, details);
  };
}

console.log('Approval policy tests');

for (const tool of ['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']) {
  check(`${tool}: ordinary files can be read outside projects`, tool, { path: outside }, 'allow');
}
check('policy itself is readable', 'Read', { file_path: path.join(project, 'policy.js') }, 'allow');
for (const secret of [
  path.join(home, '.ssh', 'config'),
  path.join(home, '.credentials.json'),
  path.join(project, '.env'),
  path.join(project, '.env.local'),
  path.join(home, '.codex', 'auth.json'),
  path.join(home, 'browser', 'Default', 'Login Data'),
]) {
  for (const tool of ['Read', 'Write', 'Edit']) {
    check(`${tool}: secret ${secret}`, tool, { file_path: secret }, 'never');
  }
  command(`shell read: secret ${secret}`, `cat ${quote(secret)}`, 'never');
}
check('Glob cannot request environment secrets', 'Glob', { pattern: '**/.env' }, 'never');

for (const tool of ['Write', 'Edit']) {
  check(`${tool}: project file`, tool, { file_path: file }, 'allow');
  check(`${tool}: own Downloads clone`, tool, { file_path: path.join(clone, 'src', 'main.js') }, 'allow', { workdir: clone }, clone);
  const namedClone = path.join(home, 'Downloads', 'BouchHub-Agent-codex');
  // A clone of the agent repo holds the approval list itself: an agent that
  // could edit (and push) it could rewrite its own rules, so it asks.
  check(`${tool}: own named agent clone`, tool, { file_path: path.join(namedClone, 'src', 'main.js') }, 'ask', { workdir: namedClone }, namedClone);
  for (const target of [
    path.join(home, 'Downloads', 'bouchhub', 'main.js'),
    path.join(home, 'AppData', 'Roaming', 'bouchhub-agent', 'main.js'),
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.codex', 'config.toml'),
    path.join(project, 'policy.js'),
    path.join(outside, 'main.js'),
    path.join(home, 'bouch-projects-other', 'main.js'),
    path.join(home, 'Downloads', 'other-clone', 'main.js'),
  ]) {
    check(`${tool}: restricted ${target}`, tool, { file_path: target }, 'ask', { workdir: clone });
  }
}
for (const cmd of ['node test.js', 'python test.py', 'npm test', 'npm run build', 'git status', 'git diff', 'git add .', 'git commit -m "test changes"', 'git push origin main', 'git reset --soft HEAD~1']) {
  command(`work: ${cmd}`, cmd, 'allow');
}
for (const cmd of ['git push --force origin main', 'git push -f origin main', 'git reset --hard', 'git clean -fd']) {
  command(`destructive git: ${cmd}`, cmd, 'ask');
}

for (const kind of ['created', 'downloaded']) {
  for (const tool of ['Bash', 'PowerShell']) {
    command(`${tool}: delete ${kind} file`, `${tool === 'Bash' ? 'rm' : 'Remove-Item'} ${quote(file)}`, 'allow', { ledger: [{ kind, path: file }] }, project, recorded('deleted', [normalized(file)]), tool);
  }
}
command('delete untracked file', `rm ${quote(file)}`, 'ask');
command('unrelated ledger entry does not authorize deletion', `rm ${quote(file)}`, 'ask', { ledger: [{ kind: 'created', path: path.join(project, 'other.txt') }] });
command('other ledger kinds do not authorize deletion', `rm ${quote(file)}`, 'ask', { ledger: [{ kind: 'read', path: file }] });
command('ledger does not authorize outside deletion', `rm ${quote(outside)}`, 'ask', { ledger: [{ kind: 'created', path: outside }] });
for (const pattern of ['*.txt', 'output?.txt']) {
  command(`wildcard deletion: ${pattern}`, `rm ${quote(path.join(project, pattern))}`, 'ask', { ledger: [{ kind: 'created', path: project }] });
}
command('mixed owned and unowned delete', `rm ${quote(file)} ${quote(path.join(project, 'unowned.txt'))}`, 'ask', { ledger: [{ kind: 'created', path: file }] });

for (const cmd of ['npm install lodash', 'pip install requests', 'python -m pip install requests']) {
  command(`official install: ${cmd}`, cmd, 'allow', {}, project, (result, details) => {
    recorded('installs', [cmd])(result, details);
    assert.strictEqual(result.install, cmd, details);
  });
}
for (const cmd of [
  'npm install https://example.invalid/pkg.tgz',
  'npm install lodash --registry https://example.invalid',
  'npm install lodash --registry=https://example.invalid',
  'pip install https://example.invalid/pkg.whl',
  'pip install requests --index-url https://example.invalid',
  'pip install requests --extra-index-url=https://example.invalid',
  'winget install Example.Package', 'choco install example', 'npm publish',
]) command(`restricted install/publish: ${cmd}`, cmd, 'ask');

command('download into project is recorded', `curl -o ${quote(file)} https://example.invalid/file`, 'allow', {}, project, recorded('downloaded', [normalized(file)]));
command('download outside project asks', `curl -o ${quote(path.join(outside, 'file.txt'))} https://example.invalid/file`, 'ask');
for (const cmd of ['curl -X POST https://example.invalid', 'curl --data payload https://example.invalid', 'curl -T ./output.txt https://example.invalid']) {
  command(`posting: ${cmd}`, cmd, 'ask');
}
for (const tool of ['WebFetch', 'WebSearch']) check(`${tool}: ordinary web access`, tool, { url: 'https://example.invalid', query: 'documentation' }, 'allow');

for (const cmd of [
  'Set-ExecutionPolicy RemoteSigned', 'netsh advfirewall show allprofiles',
  'reg add HKCU\\Software\\Example', 'schtasks /create /tn example', 'icacls ./output.txt /grant Everyone:F',
  'gh pr create', 'ssh example.invalid', 'bash -c "node test.js"',
  'cmd /c "node test.js"', 'powershell -Command "node test.js"',
  'pwsh -EncodedCommand ZQBjAGgAbwA=', 'echo $(whoami)',
]) command(`restricted command: ${cmd}`, cmd, 'ask');
for (const cmd of ['taskkill /IM bouchhub.exe /F', 'Stop-Process -Name bouchhub-agent', 'pkill -f agent.js']) {
  command(`life support: ${cmd}`, cmd, 'never');
}
for (const separator of ['&&', ';', '|']) {
  command(`all allowed chain ${separator}`, `node test.js ${separator} git status`, 'allow');
  command(`restricted second segment ${separator}`, `node test.js ${separator} npm publish`, 'ask');
  command(`restricted first segment ${separator}`, `npm publish ${separator} node test.js`, 'ask');
  command(`never segment ${separator}`, `node test.js ${separator} pkill -f agent.js`, 'never');
}
for (const q of ['"', "'"]) command(`quoted separators ${q}`, `echo ${q}hello && npm publish; ssh host | unknown${q}`, 'allow');
command('unclosed quote asks', 'echo "unfinished', 'ask');
command('chain preserves install records', 'npm install lodash && pip install requests && node test.js', 'allow', {}, project, recorded('installs', ['npm install lodash', 'pip install requests']));

for (const role of ['lead', 'agent', 'hobby']) {
  for (const name of ['script_read', 'execute_luau']) {
    check(`${role}: Studio ${name}`, `mcp__roblox-studio__${name}`, {}, role === 'lead' ? 'allow' : 'ask', { role });
  }
  for (const name of ['save_place', 'publish_place', 'upload_asset', 'generate_image']) {
    check(`${role}: Studio ${name}`, `mcp__roblox-studio__${name}`, {}, 'ask', { role });
  }
}
check('other MCP server asks even for lead', 'mcp__other__read', {}, 'ask', { role: 'lead' });
check('unknown Studio tool asks', 'mcp__roblox-studio__unknown', {}, 'ask', { role: 'lead' });
check('unknown tool asks', 'UnlistedTool', {}, 'ask');

for (const tool of ['Write', 'Edit']) {
  check(`hobby ${tool}: own folder`, tool, { file_path: path.join(hobby, 'main.js') }, 'allow', { role: 'hobby' }, hobby);
  for (const target of [file, path.join(clone, 'main.js'), path.join(home, 'bouch-projects', 'lead-hobby-other', 'main.js')]) {
    check(`hobby ${tool}: outside own folder ${target}`, tool, { file_path: target }, 'ask', { role: 'hobby', workdir: clone }, hobby);
  }
}
for (const tool of ['WebFetch', 'WebSearch']) check(`hobby: ${tool}`, tool, { url: 'https://example.invalid', query: 'docs' }, 'ask', { role: 'hobby' }, hobby);
for (const cmd of ['npm install lodash', 'pip install requests', 'pip3 install requests', 'pnpm install lodash', 'choco install example', 'curl https://example.invalid', 'wget https://example.invalid', 'git push origin main']) {
  command(`hobby restricted: ${cmd}`, cmd, 'ask', { role: 'hobby' }, hobby);
}
command('hobby local test', 'node test.js', 'allow', { role: 'hobby' }, hobby);

check('relative edit uses event cwd over ctx cwd', 'Edit', { file_path: 'main.js' }, 'allow', { cwd: outside }, project);
check('relative edit outside projects asks despite project context', 'Edit', { file_path: 'main.js' }, 'ask', { cwd: project }, outside);
check('relative traversal outside project roots asks', 'Write', { file_path: path.join('..', '..', 'Documents', 'main.js') }, 'ask');
check('relative hobby read uses event cwd', 'Read', { file_path: 'main.js' }, 'allow', { role: 'hobby' }, hobby);
check('relative read in .ssh is secret', 'Read', { file_path: 'config' }, 'never', {}, path.join(home, '.ssh'));
check('relative read of codex auth is secret', 'Read', { file_path: 'auth.json' }, 'never', {}, path.join(home, '.codex'));
check('relative write in .ssh is secret', 'Write', { file_path: 'config' }, 'never', {}, path.join(home, '.ssh'));
command('relative shell read in .ssh is secret', 'cat config', 'never', {}, path.join(home, '.ssh'));
command('relative download uses event cwd', 'curl -o output.txt https://example.invalid/file', 'allow', { cwd: outside }, project, recorded('downloaded', [normalized(file)]));
command('relative ledger deletion uses event cwd', 'rm output.txt', 'allow', { cwd: outside, ledger: [{ kind: 'downloaded', path: file }] }, project, recorded('deleted', [normalized(file)]));

// From the lead's dry run (2026-12-25): throwing output away is not a write,
// and looking at scheduled tasks or services is reading.
command('discarding errors: 2>/dev/null', 'cat BOARD.md 2>/dev/null | head -5', 'allow');
command('discarding errors: 2>$null', 'Get-Content BOARD.md 2>$null', 'allow');
command('discarding output: > nul', 'git status > nul', 'allow');
command('schtasks /query reads', 'schtasks /query /tn x', 'allow');
command('sc query reads', 'sc query wuauserv', 'allow');
command('schtasks /create still asks', 'schtasks /create /tn x /tr calc', 'ask');
command('sc config still asks', 'sc config wuauserv start= disabled', 'ask');

console.log(`\n${passed} passed, ${failed} failed (${passed + failed} checks)`);
if (failed) process.exitCode = 1;
