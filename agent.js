// When running under Electron, use the userData .env path
require('dotenv').config({
  path: process.env.BOUCHHUB_ENV_PATH || require('path').join(__dirname, '.env')
});
const fetch = require('node-fetch');
const os = require('os');
const path = require('path');
const { exec } = require('child_process');
const simpleGit = require('simple-git');
const express = require('express');
const aida = require('./aida');
const local = require('./local');

// ─── Config ────────────────────────────────────────────────
const { HUB_URL, AGENT_SECRET, DEVICE_ID, DEVICE_NAME, AGENT_PORT } = process.env;

if (!HUB_URL || !AGENT_SECRET || !DEVICE_ID || !DEVICE_NAME) {
  console.error('[Agent] Missing configuration. Run "node setup.js" first.');
  process.exit(1);
}

const PORT = parseInt(AGENT_PORT || '3001');
const HEARTBEAT_INTERVAL = 5 * 1000;
const STATS_INTERVAL = 5 * 1000;
const UPDATE_CHECK_INTERVAL = 5 * 60 * 1000;
// Where the git repo actually lives. agent.js sits AT the repo root, so `.git`
// is in __dirname — the old default of __dirname/.. pointed one level too high,
// so every `git fetch` ran in a non-repo folder and the auto-updater silently
// did nothing. Find the real repo by walking up looking for `.git`.
function findRepoRoot(start) {
  const fs = require('fs');
  let dir = start;
  for (let i = 0; i < 5; i++) {
    try { if (fs.existsSync(path.join(dir, '.git'))) return dir; } catch (_) {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}
const ROOT = process.env.BOUCHHUB_REPO_DIR || findRepoRoot(__dirname);
const GIT_EXE = process.env.BOUCHHUB_GIT_EXE || 'git';
const git = simpleGit(ROOT, {
  binary: GIT_EXE,
  config: ['core.autocrlf=false'],
  unsafe: {
    allowUnsafeCustomBinary: true,  // allow paths with spaces (e.g. Program Files)
  },
});
const AGENT_VERSION = (() => {
  try { return require('./package.json').version; } catch { return '0.0.0'; }
})();
// When running under tray.js, signal updates via exit code 42 instead of self-spawning
const UNDER_TRAY = process.env.BOUCHHUB_TRAY === '1';

let heartbeatTimer = null;
let updateTimer = null;
let statsTimer = null;
let isShuttingDown = false;

// Point a hub-provided callback URL at the SAME hub base this agent already uses
// for heartbeats. The hub historically defaulted the screen-frame callbackUrl to
// 127.0.0.1, which only reaches the hub when the agent runs ON the hub machine —
// so remote devices' screens never showed. HUB_URL is proven-good (we heartbeat
// to it), so keep only the path from the callback and re-base it onto HUB_URL.
function rebaseToHub(callbackUrl) {
  try {
    const cb = new URL(callbackUrl);
    const hub = new URL(HUB_URL);
    cb.protocol = hub.protocol;
    cb.hostname = hub.hostname;
    cb.port = hub.port; // '' for default ports (443/80), clears any stray port
    return cb.toString();
  } catch { return callbackUrl; }
}

// ─── Stats Cache ───────────────────────────────────────────
let cachedStats = {
  cpu: { usage: 0, temp: null, model: '', cores: 0 },
  gpu: { usage: null, temp: null, vramUsed: null, vramTotal: null, model: '' },
  ram: { used: 0, total: 0, pct: 0 },
  disks: [],
  network: [],
  fans: [],
  uptime: 0,
  timestamp: Date.now()
};

// ─── CPU Usage ─────────────────────────────────────────────
function getCpuTicks() {
  const cpus = os.cpus();
  let totalIdle = 0, totalTick = 0;
  cpus.forEach(cpu => {
    for (const type in cpu.times) totalTick += cpu.times[type];
    totalIdle += cpu.times.idle;
  });
  return { idle: totalIdle / cpus.length, total: totalTick / cpus.length };
}

let lastCpuTicks = getCpuTicks();
let cpuUsagePct = 0;

setInterval(() => {
  const now = getCpuTicks();
  const idleDiff = now.idle - lastCpuTicks.idle;
  const totalDiff = now.total - lastCpuTicks.total;
  cpuUsagePct = totalDiff > 0 ? Math.round((1 - idleDiff / totalDiff) * 100) : 0;
  lastCpuTicks = now;
}, 2000);

// ─── PowerShell one-shot runner ────────────────────────────
let lastNetStats = null;

function runPS(script, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('{}'), timeoutMs);
    // -EncodedCommand, not -Command "...": exec() goes through cmd.exe, which
    // ends the command at the first newline. Every multi-line script here
    // (the stats collector, the idle check) was therefore running only its
    // first line and reporting nothing - GPU "N/A", no disks, idle 0 - for
    // as long as this agent has existed. Base64 carries the whole script
    // through untouched, quotes and all.
    const encoded = Buffer.from(String(script), 'utf16le').toString('base64');
    exec(
      `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        clearTimeout(timer);
        resolve((stdout || '').trim() || '{}');
      }
    );
  });
}

async function getAllStats() {
  const script = `
$out = @{}
try { $t = (Get-WmiObject MSAcpi_ThermalZoneTemperature -Namespace root/wmi -EA Stop | Select -First 1).CurrentTemperature; $out.cpuTemp = [math]::Round(($t-2732)/10) } catch { $out.cpuTemp = $null }
try { $smi = & nvidia-smi --query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>$null; if ($smi) { $p=$smi.Trim().Split(','); $out.gpu=@{model=$p[0].Trim();temp=[int]$p[1];usage=[int]$p[2];vramUsed=[math]::Round([int]$p[3]/1024,1);vramTotal=[math]::Round([int]$p[4]/1024,1)} } } catch {}
if (-not $out.gpu) { try { $vc=Get-WmiObject Win32_VideoController -EA Stop|Select -First 1; $out.gpu=@{model=$vc.Name;temp=$null;usage=$null;vramUsed=$null;vramTotal=[math]::Round($vc.AdapterRAM/1GB,1)} } catch { $out.gpu=@{model='N/A';temp=$null;usage=$null;vramUsed=$null;vramTotal=$null} } }
try { $out.disks=@(Get-WmiObject Win32_LogicalDisk -Filter DriveType=3 -EA Stop|%{$t=[math]::Round($_.Size/1GB,1);$f=[math]::Round($_.FreeSpace/1GB,1);@{drive=$_.DeviceID;total=$t;used=[math]::Round($t-$f,1);free=$f;pct=[math]::Round(($t-$f)/$t*100)}}) } catch { $out.disks=@() }
try { $out.net=@(Get-NetAdapterStatistics -EA Stop|?{$_.ReceivedBytes -gt 0}|%{@{name=$_.Name;rx=$_.ReceivedBytes;tx=$_.SentBytes}}) } catch { $out.net=@() }
try { $out.fans=@(Get-WmiObject Win32_Fan -EA Stop|?{$_.DesiredSpeed -gt 0}|%{@{name=$_.Name;rpm=$_.DesiredSpeed}}) } catch { $out.fans=@() }
try { $out.smart=@(Get-PhysicalDisk -EA Stop|%{@{name=$_.FriendlyName;status=[string]$_.HealthStatus}}) } catch { $out.smart=@() }
try { $b=Get-WmiObject Win32_Battery -EA Stop|Select -First 1; if ($b) { $out.battery=@{pct=[int]$b.EstimatedChargeRemaining;status=[int]$b.BatteryStatus} } } catch {}
$out | ConvertTo-Json -Depth 5 -Compress`.trim();

  try {
    const out = await runPS(script);
    return JSON.parse(out);
  } catch(e) {
    return {};
  }
}

// ─── Collect All Stats ─────────────────────────────────────
async function collectStats() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const cpus = os.cpus();

  // Single PS process for all system stats — no more process pile-up
  const psStats = await getAllStats();

  // Compute network speeds from delta
  const now = Date.now();
  let network = [];
  if (psStats.net && Array.isArray(psStats.net)) {
    network = psStats.net.map(a => {
      let rxSpeed = 0, txSpeed = 0;
      if (lastNetStats) {
        const prev = lastNetStats.adapters.find(p => p.name === a.name);
        if (prev) {
          const dt = (now - lastNetStats.time) / 1000;
          rxSpeed = Math.max(0, Math.round((a.rx - prev.rx) / dt / 1024 / 1024 * 100) / 100);
          txSpeed = Math.max(0, Math.round((a.tx - prev.tx) / dt / 1024 / 1024 * 100) / 100);
        }
      }
      return { name: a.name, rxMBs: rxSpeed, txMBs: txSpeed };
    });
    lastNetStats = { time: now, adapters: psStats.net };
  }

  // AIDA64 reads the motherboard's sensor chip directly, so where it has an
  // answer it beats ours: Win32_Fan returns nothing on a desktop, and the ACPI
  // thermal zone we fall back to is often several degrees off the CPU die.
  // Entirely optional — when it isn't publishing, everything below is unchanged.
  let aidaRead = { ok: false, sensors: [] };
  try { aidaRead = await aida.read(); } catch (_) {}
  const sensors = aidaRead.ok ? aida.summarise(aidaRead.sensors) : { cpuTemp: null, gpuTemp: null, memTemp: null, fans: [] };

  const gpu = psStats.gpu ?? { model: 'N/A', temp: null, usage: null, vramUsed: null, vramTotal: null };

  cachedStats = {
    cpu: { usage: cpuUsagePct, temp: sensors.cpuTemp ?? psStats.cpuTemp ?? null, model: cpus[0]?.model?.trim() || 'Unknown', cores: cpus.length },
    // nvidia-smi is authoritative for the GPU's own die, so AIDA64 only fills a gap.
    gpu: { ...gpu, temp: gpu.temp ?? sensors.gpuTemp ?? null },
    ram: {
      used: Math.round(usedMem / 1024 / 1024 / 1024 * 10) / 10,
      total: Math.round(totalMem / 1024 / 1024 / 1024 * 10) / 10,
      pct: Math.round((usedMem / totalMem) * 100),
      temp: sensors.memTemp ?? null
    },
    disks: psStats.disks ?? [],
    network,
    fans: sensors.fans.length ? sensors.fans : (psStats.fans ?? []),
    // The full published list, so a display can mirror an AIDA64 panel item for
    // item instead of being limited to the handful of fields mapped above.
    aida: { ok: aidaRead.ok, enabled: !!aidaRead.enabled, error: aidaRead.error || null, sensors: aidaRead.sensors || [] },
    // Hardware health: SMART status per physical disk, battery charge/status.
    // Sentinel watches these for slow-degrade failures.
    smart: psStats.smart ?? [],
    battery: psStats.battery ?? null,
    uptime: Math.floor(os.uptime()),
    timestamp: Date.now()
  };
}

// ─── Express API ───────────────────────────────────────────
const app = express();
app.use(express.json({ limit: '64mb' })); // BOUCH: base64 image uploads (faces, hero stills) exceed the 100kb default

app.use((req, res, next) => {
  if (req.headers['x-agent-secret'] !== AGENT_SECRET) return res.status(403).json({ error: 'Forbidden' });
  next();
});

app.get('/stats', (req, res) => res.json(cachedStats));

// ─── Local AI stack (Ollama + ComfyUI) ─────────────────────────────────────
// These proxy to services bound to 127.0.0.1 on this PC. They are reachable
// only through this agent, which the AGENT_SECRET check above already guards,
// so the local model and generation queue never sit open on the LAN.
app.get('/local/health', async (req, res) => {
  try { res.json(await local.health()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/local/chat', async (req, res) => {
  try { res.json(await local.chat(req.body || {})); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

// Free the machine. `both` by default, because the reason anyone presses this
// is that something will not fit, and unloading only one side leaves the other
// holding the memory.
app.get('/local/models', async (req, res) => {
  try { res.json(await local.listModels()); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

// Install a model into Ollama on demand — the deputy uses this to bring down a
// stronger code model for its worker. Long by nature (a multi-GB download), so
// the hub calls it with a matching timeout and in the background.
app.post('/local/pull', async (req, res) => {
  const model = req.body && req.body.model;
  if (!model) return res.status(400).json({ error: 'Missing model' });
  try { res.json(await local.pullModel(model)); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

app.post('/local/unload', async (req, res) => {
  const what = req.body?.what || 'both';
  const out = {};
  // `all: true` drops every loaded Ollama model (game mode), not just the default one.
  if (what === 'text' || what === 'both') out.text = req.body?.all ? await local.unloadAllText() : await local.unloadText(req.body?.model);
  if (what === 'comfy' || what === 'both') out.comfy = await local.freeComfy();
  res.json({ ok: Object.values(out).some(r => r && r.ok), ...out });
});

// Run a workflow. `unloadText` first is the difference between a generation
// that fits in 16GB and one that dies halfway: a resident 27B model and FLUX
// will not share the card.
app.post('/local/comfy/run', async (req, res) => {
  try {
    if (req.body?.unloadText !== false) await local.unloadText();
    const result = await local.runWorkflow(req.body.workflow, { timeoutMs: req.body.timeoutMs });
    res.json(result);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Hand a produced file back as raw bytes for the hub to store.
app.get('/local/comfy/file', async (req, res) => {
  try {
    const { buffer, contentType } = await local.fetchOutput({
      filename: req.query.filename, subfolder: req.query.subfolder || '', type: req.query.type || 'output',
    });
    res.set('Content-Type', contentType).send(buffer);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Put an image INTO ComfyUI — face references, or a hero still on its way to
// the video workflow. Body: { filename, dataBase64 }.
app.post('/local/comfy/upload', async (req, res) => {
  try {
    const buf = Buffer.from(String(req.body.dataBase64 || ''), 'base64');
    if (!buf.length) return res.status(400).json({ error: 'no image data' });
    res.json(await local.uploadInput(buf, req.body.filename || `upload-${Date.now()}.png`));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.post('/local/comfy/interrupt', async (req, res) => res.json(await local.interrupt()));

// Is Alex at the machine? The deputy only works while he is away, so this has
// to be a real signal rather than a guess from clock time. GetLastInputInfo is
// the one Windows itself uses for the idle timer, and it counts keyboard and
// mouse across every session — not just this process.
//
// A media or game window also counts as "in use": he may be watching something
// without touching anything, and taking the GPU then would be worse than taking
// it while he types.
//
// Matched by EXACT process name. A substring match here is not a small mistake:
// -match 'rl' hits "NVIDIA Overlay" and "EOSOverlayRenderer", both of which run
// permanently, so the machine reports itself busy forever and the deputy never
// starts. It did exactly that.
// ─── Hub watchdog ───────────────────────────────────────────────────────────
// The deputy works unattended, so the thing most likely to go unnoticed is the
// hub going down at 3am and staying down. This agent runs on the same machine
// and outlives the hub, which makes it the right place to watch from.
//
// Deliberately conservative: several consecutive failures before acting, one
// restart per cooldown, and it gives up rather than looping. A watchdog that
// restarts a genuinely broken hub every minute turns one outage into a
// thousand log lines and hides the actual cause.
const WATCHDOG = {
  enabled: process.env.HUB_WATCHDOG !== '0',
  failures: 0,
  needed: Number(process.env.HUB_WATCHDOG_FAILURES || 3),
  lastRestart: 0,
  cooldownMs: Number(process.env.HUB_WATCHDOG_COOLDOWN_MS || 10 * 60 * 1000),
  restarts: 0,
  maxRestarts: Number(process.env.HUB_WATCHDOG_MAX || 3),
};

async function checkHub() {
  if (!WATCHDOG.enabled || isShuttingDown) return;
  let ok = false;
  try {
    const res = await fetch(`${HUB_URL}/api/health`, { timeout: 10000 });
    ok = res.ok;
  } catch (_) { ok = false; }

  if (ok) {
    if (WATCHDOG.failures) console.log(`[Watchdog] hub is back after ${WATCHDOG.failures} failed check(s)`);
    WATCHDOG.failures = 0;
    WATCHDOG.restarts = 0;          // a healthy hub resets the budget
    return;
  }

  WATCHDOG.failures++;
  console.warn(`[Watchdog] hub health check failed (${WATCHDOG.failures}/${WATCHDOG.needed})`);
  if (WATCHDOG.failures < WATCHDOG.needed) return;

  const since = Date.now() - WATCHDOG.lastRestart;
  if (since < WATCHDOG.cooldownMs) return;
  if (WATCHDOG.restarts >= WATCHDOG.maxRestarts) {
    // Stop trying. If three restarts did not fix it, a fourth will not either,
    // and the loop would bury the reason.
    console.error(`[Watchdog] hub still down after ${WATCHDOG.restarts} restarts — leaving it alone`);
    return;
  }

  WATCHDOG.lastRestart = Date.now();
  WATCHDOG.restarts++;
  console.warn(`[Watchdog] restarting the hub (attempt ${WATCHDOG.restarts}/${WATCHDOG.maxRestarts})`);
  const cmd = process.env.HUB_START_CMD
    || `powershell -NoProfile -Command "Start-Process -WindowStyle Hidden node -ArgumentList 'server.js' -WorkingDirectory '${process.env.HUB_DIR || (os.homedir() + '\\Downloads\\bouchhub\\hub')}'"`;
  exec(cmd, { windowsHide: true, timeout: 60000 }, (err) => {
    if (err) console.error(`[Watchdog] restart failed: ${err.message}`);
  });
}

app.get('/watchdog', (req, res) => res.json({
  ...WATCHDOG, hubUrl: HUB_URL,
}));

app.get('/idle', async (req, res) => {
  const script = `
Add-Type @"
using System;using System.Runtime.InteropServices;
public class I { [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
[DllImport("kernel32.dll")] public static extern uint GetTickCount(); }
"@
$i = New-Object I+LASTINPUTINFO; $i.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($i)
[void][I]::GetLastInputInfo([ref]$i)
$idle = [math]::Round(([I]::GetTickCount() - $i.dwTime) / 1000)
$watch = @('valorant','valorant-win64-shipping','rocketleague','fortniteclient-win64-shipping','obs64','obs32','vlc','mpc-hc64','mpc-be64','netflix','wmplayer')
$busy = @(Get-Process -EA SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $watch -contains $_.ProcessName }).Count
@{ idleSeconds = $idle; foregroundBusy = ($busy -gt 0) } | ConvertTo-Json -Compress`.trim();
  try {
    const out = await runPS(script, 15000);
    const parsed = JSON.parse(out);
    const idleSeconds = Number(parsed.idleSeconds) || 0;
    const thresholdS = Number(req.query.thresholdS) || 600;
    res.json({
      idleSeconds,
      thresholdS,
      // "Away" is idle past the threshold AND nothing playing. Both, because
      // either alone gets it wrong in a way Alex would notice.
      away: idleSeconds >= thresholdS && !parsed.foregroundBusy,
      foregroundBusy: !!parsed.foregroundBusy,
    });
  } catch (e) {
    // Unknown is not away. Failing to read the idle timer must never be read
    // as permission to start work.
    res.json({ idleSeconds: 0, away: false, error: e.message });
  }
});

// Game mode: is a game running? The hub polls this and pauses its background
// work while one is (see game.js for what counts).
const game = require('./game');
app.get('/game', async (req, res) => {
  try { res.json(await game.detect({ gpuUsage: cachedStats.gpu ? cachedStats.gpu.usage : null })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Warm up: raise the power-state floors in steps before gaming (power.js).
// The hub runs the schedule; these are the single steps.
const power = require('./power');
const powerRoute = (fn) => async (req, res) => {
  if (process.platform !== 'win32') return res.status(501).json({ error: 'power schemes are Windows-only' });
  try { res.json(await fn(req.body || {})); }
  catch (e) { res.status(e.elevation ? 403 : 500).json({ error: e.message, elevation: !!e.elevation }); }
};
app.get('/power/status', powerRoute(() => power.status()));
app.post('/power/warm/prepare', powerRoute((b) => power.prepare({ originalHint: b.originalHint || null })));
app.post('/power/warm/stage', powerRoute((b) => power.applyStage({ warmGuid: b.warmGuid, stage: b.stage, baseline: b.baseline || {} })));
app.post('/power/warm/restore', powerRoute((b) => power.restore({ originalGuid: b.originalGuid, warmGuid: b.warmGuid || null })));

// The face-match photo pipeline, end to end. Three stages: ComfyUI makes the
// base image, insightface swaps the faces in frame order, ComfyUI restores and
// upscales. Orchestrated here because stage two is a subprocess and the other
// two are ordinary workflow runs.
//
// Body: { baseWorkflow, finishWorkflow, refs:[{slot,dataBase64}], keepBase }
app.post('/local/comfy/faceswap-photo', async (req, res) => {
  const fsp = require('fs');
  const pathMod = require('path');
  const osMod = require('os');
  const work = fsp.mkdtempSync(pathMod.join(osMod.tmpdir(), 'bouch-photo-'));
  const stages = [];
  try {
    // The text model and FLUX Q8 will not share a 16GB card.
    await local.unloadText();

    // 1 — base image
    const t0 = Date.now();
    const base = await local.runWorkflow(req.body.baseWorkflow, { timeoutMs: 15 * 60 * 1000 });
    const baseFile = base.files[base.files.length - 1];
    const baseBytes = await local.fetchOutput(baseFile);
    const basePath = pathMod.join(work, 'base.png');
    fsp.writeFileSync(basePath, baseBytes.buffer);
    stages.push({ stage: 'base', ms: Date.now() - t0 });

    // 2 — positional swap, in ComfyUI's venv
    const t1 = Date.now();
    const refPaths = (req.body.refs || []).map((r, i) => {
      const p = pathMod.join(work, `ref${i}${r.ext || '.png'}`);
      fsp.writeFileSync(p, Buffer.from(String(r.dataBase64 || ''), 'base64'));
      return p;
    });
    if (!refPaths.length) throw new Error('no reference faces were sent');
    const swapPath = pathMod.join(work, 'swapped.png');
    const swap = await local.swapFaces({ basePath, refPaths, outPath: swapPath });
    stages.push({ stage: 'swap', ms: Date.now() - t1, ...swap });

    // 3 — restore + upscale
    const t2 = Date.now();
    const up = await local.uploadInput(fsp.readFileSync(swapPath), `bouch-swap-${Date.now()}.png`);
    const finishWorkflow = JSON.parse(JSON.stringify(req.body.finishWorkflow));
    for (const node of Object.values(finishWorkflow)) {
      if (node && node._meta && node._meta.title === 'BOUCH_INPUT_IMAGE') node.inputs.image = up.name;
    }
    const done = await local.runWorkflow(finishWorkflow, { timeoutMs: 15 * 60 * 1000 });
    stages.push({ stage: 'finish', ms: Date.now() - t2 });

    res.json({
      files: done.files, file: done.files[done.files.length - 1],
      stages, tookMs: stages.reduce((a, s) => a + s.ms, 0),
      // Worth surfacing: a CPU swap is about a minute and explains an otherwise
      // baffling wait on an otherwise fast machine.
      swapProvider: swap.provider, facesDetected: swap.facesDetected,
      swapped: swap.swapped, note: swap.note || null,
    });
  } catch (e) {
    res.status(502).json({ error: e.message, stages });
  } finally {
    try { fsp.rmSync(work, { recursive: true, force: true }); } catch (_) {}
  }
});

app.get('/info', (req, res) => {
  res.json({
    deviceId: DEVICE_ID, deviceName: DEVICE_NAME,
    platform: process.platform, arch: os.arch(), hostname: os.hostname(),
    cpuModel: os.cpus()[0]?.model?.trim(), cores: os.cpus().length,
    totalRam: Math.round(os.totalmem() / 1024 / 1024 / 1024 * 10) / 10,
    nodeVersion: process.version,
    agentVersion: AGENT_VERSION,
    underTray: UNDER_TRAY,
  });
});

app.get('/version', (req, res) => {
  res.json({ version: AGENT_VERSION, underTray: UNDER_TRAY });
});

// Hub calls this when the device is deleted — signal Electron to show disconnect UI
app.post('/disconnect', (req, res) => {
  res.json({ success: true });
  console.log('[Agent] Disconnect signal received from hub');
  // Signal the tray wrapper via a special exit code
  setTimeout(() => process.exit(43), 500); // 43 = disconnected by hub
});

app.post('/update/check', async (req, res) => {
  const result = await checkForUpdates(false);
  res.json(result);
});

app.post('/update/force', async (req, res) => {
  // Responds immediately, update happens async
  res.json({ status: 'checking' });
  await checkForUpdates(true);
});

// Process list via PowerShell
app.get('/processes', async (req, res) => {
  try {
    const out = await runPS(
      'Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 30 | ForEach-Object { $_.Name + "," + [math]::Round($_.WorkingSet64/1MB,1) + "," + $_.Id + "," + [math]::Round($_.CPU,1) } | Out-String'
    );
    const processes = out.split('\n').filter(l => l.trim() && l.includes(',')).map(line => {
      const parts = line.trim().split(',');
      if (parts.length < 3) return null;
      return {
        name: parts[0],
        ramMB: parseFloat(parts[1]) || 0,
        pid: parseInt(parts[2]) || 0,
        cpu: parseFloat(parts[3]) || 0
      };
    }).filter(Boolean);
    res.json(processes);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Remote Terminal UI (port 3002) ───────────────────────────────────────────
const termApp = require('express')();
const TERM_PORT = 3002;

termApp.get('/', (req, res) => {
  if (req.query.secret !== process.env.AGENT_SECRET) {
    return res.status(403).send('<h2>403 Forbidden</h2>');
  }
  const hostname = require('os').hostname();
  res.send(`<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>BouchHub Terminal</title>
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
body { background: #07070f; color: #e8e8f0; font-family: 'Courier New', monospace; display: flex; flex-direction: column; height: 100vh; }
.header { background: #0e0e1a; border-bottom: 1px solid #1a1a2e; padding: 10px 20px; display: flex; align-items: center; justify-content: space-between; flex-shrink: 0; }
.logo { font-family: sans-serif; font-weight: 800; font-size: 16px; }
.logo span { color: #7c6aff; }
.hostname { font-size: 11px; color: #5a5a7a; letter-spacing: 1px; }
#output { flex: 1; overflow-y: auto; padding: 12px 20px; font-size: 13px; line-height: 1.6; white-space: pre-wrap; word-break: break-all; }
#output::-webkit-scrollbar { width: 4px; }
#output::-webkit-scrollbar-thumb { background: #1a1a2e; }
.line.out { color: #e8e8f0; }
.line.err { color: #ff6a6a; }
.line.cmd { color: #7c6aff; }
.cwd { font-size: 11px; color: #5a5a7a; padding: 4px 20px 8px; background: #0e0e1a; border-top: 1px solid #1a1a2e; flex-shrink: 0; }
.input-row { display: flex; align-items: center; background: #0e0e1a; border-top: 1px solid #1a1a2e; padding: 8px 20px; gap: 8px; flex-shrink: 0; }
.prompt { color: #7c6aff; flex-shrink: 0; font-size: 13px; }
#cmdInput { flex: 1; background: transparent; border: none; color: #e8e8f0; font-family: inherit; font-size: 13px; outline: none; }
</style>
</head>
<body>
<div class="header">
  <div class="logo">Bouch<span>Hub</span></div>
  <div class="hostname">Terminal — ${hostname}</div>
</div>
<div id="output"><div class="line out">Connected to ${hostname}. Type commands below.</div></div>
<div class="cwd" id="cwd">PS &gt; ${process.cwd()}</div>
<div class="input-row">
  <div class="prompt">PS &gt;</div>
  <input id="cmdInput" autofocus placeholder="Enter command..." autocomplete="off">
</div>
<script>
const secret = new URLSearchParams(location.search).get('secret');
let cwd = ${JSON.stringify(process.env.USERPROFILE || 'C:\\Users\\alexi')};
const output = document.getElementById('output');
const input = document.getElementById('cmdInput');
const cwdEl = document.getElementById('cwd');
const history = [];
let histIdx = -1;

function addLine(text, cls) {
  const d = document.createElement('div');
  d.className = 'line ' + cls;
  d.textContent = text;
  output.appendChild(d);
  output.scrollTop = output.scrollHeight;
}

input.addEventListener('keydown', async (e) => {
  if (e.key === 'ArrowUp') { if (histIdx < history.length-1) { histIdx++; input.value = history[histIdx]; } e.preventDefault(); return; }
  if (e.key === 'ArrowDown') { if (histIdx > 0) { histIdx--; input.value = history[histIdx]; } else { histIdx = -1; input.value = ''; } e.preventDefault(); return; }
  if (e.key !== 'Enter') return;
  const cmd = input.value.trim();
  if (!cmd) return;
  history.unshift(cmd);
  histIdx = -1;
  input.value = '';
  addLine('PS > ' + cmd, 'cmd');
  try {
    const r = await fetch('/terminal/run?secret=' + encodeURIComponent(secret), {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ command: cmd, cwd })
    });
    const d = await r.json();
    if (d.output) addLine(d.output, 'out');
    if (d.error) addLine(d.error, 'err');
    if (d.cwd) { cwd = d.cwd; cwdEl.textContent = 'PS > ' + cwd; }
  } catch(e) { addLine('Error: ' + e.message, 'err'); }
});
</script>
</body>
</html>`);
});

termApp.use(require('express').json());

termApp.post('/terminal/run', async (req, res) => {
  if (req.query.secret !== process.env.AGENT_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { command, cwd } = req.body;
  if (!command) return res.status(400).json({ error: 'No command' });

  if (command.trim().toLowerCase().startsWith('cd ')) {
    const newDir = command.trim().slice(3).trim();
    const resolved = require('path').resolve(cwd || process.cwd(), newDir);
    try {
      require('fs').accessSync(resolved);
      return res.json({ output: '', cwd: resolved });
    } catch { return res.json({ error: 'Directory not found: ' + resolved, cwd }); }
  }

  try {
    const output = await new Promise((resolve, reject) => {
      exec(command, {
        shell: 'powershell.exe',
        cwd: cwd || process.cwd(),
        timeout: 60000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      }, (err, stdout, stderr) => {
        if (err && !stdout && !stderr) return reject(err);
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      });
    });
    res.json({ output: (output.stdout + output.stderr).trim(), cwd: cwd || process.cwd() });
  } catch (e) {
    res.json({ error: e.message, cwd: cwd || process.cwd() });
  }
});

termApp.listen(TERM_PORT, '0.0.0.0', () => {
  console.log('[Agent] Remote terminal available at http://<ip>:' + TERM_PORT + '/?secret=<AGENT_SECRET>');
});

// Run any shell command
app.post('/command', async (req, res) => {
  const { command } = req.body;
  if (!command) return res.status(400).json({ error: 'Missing command' });
  // Thirty seconds is right for the chat tab, where someone is watching a
  // spinner. It is not right for a test run or a push, which the deputy does
  // unattended — those were being killed halfway and reported as failures.
  // Caller's choice, with a ceiling, and the old default when it says nothing.
  const timeout = Math.min(Math.max(Number(req.body.timeoutMs) || 30000, 1000), 15 * 60 * 1000);
  try {
    const output = await new Promise((resolve, reject) => {
      exec(command, { shell: 'powershell.exe', timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        // A failed command's real cause is on stderr — "fetch is not defined",
        // "EADDRINUSE", a stack trace. Node's own `err.message` is only
        // "Command failed: <the whole command>", so rejecting the bare err threw
        // the one useful part away, and every failure reached the deputy as its
        // own command echoed back with no reason to act on. Surface stderr (or a
        // timeout note) instead. The resolve path is unchanged, so nothing that
        // used to count as success now counts as failure.
        if (err && !stdout) {
          const cause = String(stderr || '').trim();
          const timedOut = err.killed || err.signal === 'SIGTERM';
          return reject(new Error(
            timedOut ? `timed out after ${Math.round(timeout / 1000)}s${cause ? ` — ${cause}` : ''}`
                     : (cause || err.message || 'command failed')));
        }
        resolve((stdout || '') + (stderr || ''));
      });
    });
    res.json({ success: true, output: output.trim() });
  } catch (e) {
    res.status(500).json({ error: e.message, output: '' });
  }
});

// Kill process by name (all instances)
app.post('/processes/killbyname', async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Missing name' });
  const safeName = name.replace(/[^a-zA-Z0-9\-_\.]/g, '');
  try {
    await runPS(`taskkill /F /IM "${safeName}.exe" /T`);
    res.json({ success: true, name: safeName });
  } catch (e) {
    try {
      await runPS(`Stop-Process -Name "${safeName}" -Force -ErrorAction SilentlyContinue`);
      res.json({ success: true, name: safeName });
    } catch (e2) {
      res.status(500).json({ error: e2.message });
    }
  }
});

// Kill process by PID
app.post('/processes/kill', async (req, res) => {
  const { pid } = req.body;
  if (!pid) return res.status(400).json({ error: 'Missing pid' });
  try {
    // Try taskkill first (more reliable on Windows for stubborn processes)
    await runPS(`taskkill /F /PID ${parseInt(pid)}`);
    res.json({ success: true, pid });
  } catch (e) {
    try {
      // Fallback to Stop-Process
      await runPS(`Stop-Process -Id ${parseInt(pid)} -Force`);
      res.json({ success: true, pid });
    } catch (e2) {
      res.status(500).json({ error: e2.message });
    }
  }
});

// ─── Browser Automation Routes ─────────────────────────────
let browserModule;
try { browserModule = require('./browser'); } catch (e) {
  console.warn('[Agent] Playwright not available:', e.message);
}

app.post('/browser/navigate', async (req, res) => {
  if (!browserModule) return res.status(503).json({ error: 'Playwright not installed. Run: npx playwright install chromium' });
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'Missing url' });
  try { res.json({ success: true, ...(await browserModule.navigate(url)) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Search a selling platform (facebook | kijiji | ebay) for recent listings,
// using the logged-in BouchHub Chrome profile. Powers hub-side Item Hunts.
app.post('/browser/marketplace/search', async (req, res) => {
  if (!browserModule) return res.status(503).json({ error: 'Playwright not installed' });
  const { platform, query, options } = req.body || {};
  if (!platform || !query) return res.status(400).json({ error: 'platform and query required' });
  try { res.json(await browserModule.marketplaceSearch(platform, query, options || {})); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Read the visible text + metadata of a single page (for parsing a pasted link).
app.post('/browser/extract', async (req, res) => {
  if (!browserModule) return res.status(503).json({ error: 'Playwright not installed' });
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url required' });
  try { res.json(await browserModule.extractPage(url)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Claude Code autopilot (uses the owner's Max plan on this machine) ─────────
let claudeModule;
try { claudeModule = require('./claude'); } catch (e) { console.warn('[Agent] claude module unavailable:', e.message); }

// Whether a provider (claude|codex|gemini) may run now. Claude carries the Max
// usage gate; the others report always-runnable.
app.post('/claude/status', async (req, res) => {
  if (!claudeModule) return res.status(503).json({ error: 'claude module unavailable' });
  const provider = (req.body || {}).provider || 'claude';
  try { res.json(await claudeModule.status(provider)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Launch an autonomous agent session (provider defaults to claude) with a
// handoff prompt, auto-accepting permissions, in the given folder.
app.post('/claude/work', async (req, res) => {
  if (!claudeModule) return res.status(503).json({ error: 'claude module unavailable' });
  const { prompt, cwd, autoAccept, provider, model } = req.body || {};
  if (!prompt) return res.status(400).json({ error: 'prompt required' });
  try { res.json(claudeModule.work({ provider: provider || 'claude', prompt, cwd, autoAccept: autoAccept !== false, model })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// One-shot completion on the owner's subscription — the hub's LLM features call
// this so they run on Max/Pro instead of the metered API.
app.post('/claude/complete', async (req, res) => {
  if (!claudeModule) return res.status(503).json({ error: 'claude module unavailable' });
  const { prompt, provider } = req.body || {};
  if (!prompt) return res.status(400).json({ error: 'prompt required' });
  try { res.json(await claudeModule.complete({ provider: provider || 'claude', prompt })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Voice question: streamed `claude -p` (stream-json → NDJSON) with the hub's
// tools over MCP. The hub's voice assistant is the only caller.
app.post('/claude/voice', async (req, res) => {
  if (!claudeModule) return res.status(503).json({ error: 'claude module unavailable' });
  const body = req.body || {};
  if (!body.prompt) return res.status(400).json({ error: 'prompt required' });
  try { await claudeModule.voice({ ...body, provider: body.provider || 'claude' }, res); }
  catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); else { try { res.end(); } catch (_) {} } }
});

// Pre-flight: report whether a provider's CLI + its work folder are present.
app.post('/claude/preflight', async (req, res) => {
  if (!claudeModule) return res.status(503).json({ error: 'claude module unavailable' });
  const provider = (req.body || {}).provider || 'claude';
  try { res.json(await claudeModule.preflight(provider)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Alex's lead: start a run (returns at once with an id), poll it, stop it all.
app.post('/lead/start', async (req, res) => {
  if (!claudeModule) return res.status(503).json({ error: 'claude module unavailable' });
  const b = req.body || {};
  if (!b.prompt) return res.status(400).json({ error: 'prompt required' });
  try { res.json(await claudeModule.leadStart({ prompt: b.prompt, resume: b.resume, cwd: b.cwd, role: b.role === 'hobby' ? 'hobby' : 'lead', job: b.job, studio: b.studio !== false, model: b.model, timeoutMs: b.timeoutMs, token: b.token })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/lead/status', (req, res) => {
  if (!claudeModule) return res.status(503).json({ error: 'claude module unavailable' });
  res.json(claudeModule.leadStatus(String((req.body || {}).id || '')));
});
app.post('/lead/stop', async (req, res) => {
  if (!claudeModule) return res.status(503).json({ error: 'claude module unavailable' });
  try { res.json(await claudeModule.leadStop()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// The approval list's self-test, for the hub's status page and the dry run.
app.post('/lead/policy-check', (req, res) => {
  if (!claudeModule) return res.status(503).json({ error: 'claude module unavailable' });
  try { res.json(claudeModule.policySelfTest()); } catch (e) { res.status(500).json({ error: e.message }); }
});

// Recent console output of a provider's work sessions.
app.post('/claude/console', async (req, res) => {
  if (!claudeModule) return res.status(503).json({ error: 'claude module unavailable' });
  const { provider, lines } = req.body || {};
  try { res.json(claudeModule.consoleTail(provider || 'claude', lines)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Clip Scanning ────────────────────────────────────────────────────────────
// N worker loops that claim recordings from the hub and run the ffmpeg →
// audio-detect → transcribe → score → cut pipeline locally, where the footage is.
let clipWorker = null;
try { clipWorker = require('./clipWorker'); }
catch (e) { console.warn('[Agent] clip worker unavailable:', e.message); }

// Pick a batch back up after an agent restart. The worker's running flag lives
// in this process, so an update used to leave the workers silently stopped while
// the dashboard still showed them running; the hub remembers the intent.
if (clipWorker) {
  setTimeout(() => {
    clipWorker.resume()
      .then(r => console.log(`[Agent] clip-scan resume: ${r.running ? `running ${r.workers} worker(s)` : (r.reason || 'not resuming')}`))
      .catch(e => console.warn('[Agent] clip-scan resume failed:', e.message));
  }, 10000).unref?.();
}

app.post('/clipscan/start', async (req, res) => {
  if (!clipWorker) return res.status(503).json({ error: 'clip worker unavailable' });
  try { res.json(await clipWorker.start({ count: (req.body || {}).count })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/clipscan/stop', (req, res) => {
  if (!clipWorker) return res.status(503).json({ error: 'clip worker unavailable' });
  res.json(clipWorker.stop());
});

app.get('/clipscan/status', (req, res) => {
  if (!clipWorker) return res.status(503).json({ error: 'clip worker unavailable' });
  res.json(clipWorker.status());
});

// Are ffmpeg/ffprobe actually runnable here? Surfaced so a missing tool is a
// clear message in the UI rather than a mystery failure mid-batch.
app.get('/clipscan/preflight', async (req, res) => {
  try {
    // Report the agent build too: the clip pipeline lives in required modules, so
    // a running agent keeps serving old code until it restarts. Seeing the
    // version here answers "did my fix actually land?" in one call.
    res.json({ agentVersion: AGENT_VERSION, ...(await require('./clipMedia').preflight()) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// What does a real Steam clip folder actually look like? Steam's layout varies
// by client version, so this reports what's on disk for one folder.
app.post('/clipscan/inspect', (req, res) => {
  const { folder } = req.body || {};
  if (!folder) return res.status(400).json({ error: 'folder is required' });
  try {
    const info = require('./clipMedia').inspectFolder(folder);
    res.json({
      layout: info.layout,
      manifest: info.manifest,
      counts: { files: info.files.length, segments: info.segments.length, inits: info.inits.length },
      sample: info.files.slice(0, 40),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/browser/instagram/login', async (req, res) => {
  if (!browserModule) return res.status(503).json({ error: 'Playwright not installed' });
  const username = process.env.INSTAGRAM_USERNAME;
  const password = process.env.INSTAGRAM_PASSWORD;
  if (!username || !password) return res.status(400).json({ error: 'INSTAGRAM_USERNAME and INSTAGRAM_PASSWORD not set in agent .env' });
  try { res.json(await browserModule.instagramLogin(username, password)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/browser/instagram/dm', async (req, res) => {
  if (!browserModule) return res.status(503).json({ error: 'Playwright not installed' });
  const { recipient, message } = req.body;
  if (!recipient || !message) return res.status(400).json({ error: 'Missing recipient or message' });
  try {
    if (!browserModule.isOpen()) {
      const u = process.env.INSTAGRAM_USERNAME, p = process.env.INSTAGRAM_PASSWORD;
      if (u && p) await browserModule.instagramLogin(u, p);
    }
    res.json(await browserModule.instagramSendDM(recipient, message));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Batch DM — sends to multiple recipients sequentially, closes browser when done
app.post('/browser/instagram/dm/batch', async (req, res) => {
  if (!browserModule) return res.status(503).json({ error: 'Playwright not installed' });
  const { recipients, message } = req.body;
  if (!Array.isArray(recipients) || !recipients.length || !message)
    return res.status(400).json({ error: 'Missing recipients array or message' });
  try {
    if (!browserModule.isOpen()) {
      const u = process.env.INSTAGRAM_USERNAME, p = process.env.INSTAGRAM_PASSWORD;
      if (u && p) await browserModule.instagramLogin(u, p);
    }
    const results = [];
    for (const recipient of recipients) {
      try {
        await browserModule.instagramSendDM(recipient, message);
        results.push({ recipient, success: true });
        console.log(`[Agent] DM sent to @${recipient}`);
      } catch (e) {
        results.push({ recipient, success: false, error: e.message });
        console.error(`[Agent] DM failed for @${recipient}: ${e.message}`);
      }
    }
    await browserModule.closeBrowser();
    const allOk = results.every(r => r.success);
    res.json({ success: allOk, results });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/browser/close', async (req, res) => {
  if (!browserModule) return res.status(503).json({ error: 'Playwright not installed' });
  try { await browserModule.closeBrowser(); res.json({ success: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/browser/info', async (req, res) => {
  if (!browserModule) return res.json({ isOpen: false, error: 'Playwright not installed' });
  res.json({ isOpen: browserModule.isOpen(), ...(await browserModule.getPageInfo()) });
});

app.get('/browser/screenshot', async (req, res) => {
  if (!browserModule) return res.status(503).json({ error: 'Playwright not installed' });
  const img = await browserModule.screenshot();
  if (!img) return res.status(503).json({ error: 'No browser open' });
  res.json({ screenshot: img });
});

const fs = require('fs');
const multer = require('multer');

// Pinned locations
app.get('/files/pinned', (req, res) => {
  const home = os.homedir();
  const pins = [
    { name: 'Desktop', path: path.join(home, 'Desktop') },
    { name: 'Downloads', path: path.join(home, 'Downloads') },
    { name: 'Documents', path: path.join(home, 'Documents') },
    { name: 'C:\\', path: 'C:\\' },
  ].filter(p => {
    try { fs.accessSync(p.path); return true; } catch { return false; }
  });
  res.json(pins);
});

// List directory
app.get('/files', (req, res) => {
  const dirPath = req.query.path;
  if (!dirPath) return res.status(400).json({ error: 'Missing path' });
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const items = entries.map(e => {
      const fullPath = path.join(dirPath, e.name);
      let size = null, modified = null;
      try {
        const stat = fs.statSync(fullPath);
        size = e.isFile() ? stat.size : null;
        modified = stat.mtime.toISOString();
      } catch (_) {}
      return {
        name: e.name,
        path: fullPath,
        isDir: e.isDirectory(),
        size,
        modified
      };
    }).sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    res.json({ path: dirPath, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Download file
app.get('/files/download', (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'Missing path' });
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    res.download(filePath, path.basename(filePath));
  } catch (err) {
    res.status(404).json({ error: 'File not found or not readable' });
  }
});

// Upload file
const upload = multer({ dest: os.tmpdir() });
app.post('/files/upload', upload.single('file'), (req, res) => {
  const destDir = req.query.path;
  if (!destDir || !req.file) return res.status(400).json({ error: 'Missing path or file' });
  const destPath = path.join(destDir, req.file.originalname);
  try {
    fs.renameSync(req.file.path, destPath);
    res.json({ success: true, path: destPath });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete file or folder
app.delete('/files', (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'Missing path' });
  try {
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      fs.rmSync(filePath, { recursive: true, force: true });
    } else {
      fs.unlinkSync(filePath);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create folder
app.post('/files/mkdir', (req, res) => {
  const { path: dirPath } = req.body;
  if (!dirPath) return res.status(400).json({ error: 'Missing path' });
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ─── Screen Capture Routes ──────────────────────────────────
let screenModule;
try { screenModule = require('./screen'); } catch (e) {
  console.warn('[Agent] screen module not available:', e.message);
}

// GET /screen/monitors — list displays
app.get('/screen/monitors', async (req, res) => {
  if (!screenModule) return res.status(503).json({ error: 'screen module not available' });
  try { res.json({ monitors: await screenModule.getMonitors() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /screen/start — begin streaming frames to hub
app.post('/screen/start', async (req, res) => {
  if (!screenModule) return res.status(503).json({ error: 'screen module not available' });
  const { monitorIndex, agentSecret, fps } = req.body;
  if (!req.body.callbackUrl) return res.status(400).json({ error: 'callbackUrl required' });
  const callbackUrl = rebaseToHub(req.body.callbackUrl);
  try {
    const result = await screenModule.startStream({ monitorIndex: monitorIndex || 0, callbackUrl, agentSecret, fps });
    // Notify the Electron tray to show sharing notification
    if (process.env.BOUCHHUB_TRAY) {
      try { process.send && process.send({ type: 'screen_sharing_started' }); } catch (_) {}
    }
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /screen/stop — stop streaming
app.post('/screen/stop', async (req, res) => {
  if (!screenModule) return res.status(503).json({ error: 'screen module not available' });
  try {
    await screenModule.stopStream();
    if (process.env.BOUCHHUB_TRAY) {
      try { process.send && process.send({ type: 'screen_sharing_stopped' }); } catch (_) {}
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /screen/input — receive mouse/keyboard events from hub
app.post('/screen/input', async (req, res) => {
  if (!screenModule) return res.status(503).json({ error: 'screen module not available' });
  try { res.json(await screenModule.handleInput(req.body)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Retry the bind on EADDRINUSE — during a self-update restart the old process
// may not have released the port yet. Without this, the fresh agent would crash
// on launch and the update would leave nothing running.
function listenWithRetry(port, host, attempt = 0) {
  const server = app.listen(port, host, () => console.log(`[Agent] API listening on port ${port}`));
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && attempt < 20) {
      if (attempt === 0) console.warn(`[Agent] Port ${port} busy (restart in progress?) — retrying…`);
      try { server.close(); } catch (_) {}
      setTimeout(() => listenWithRetry(port, host, attempt + 1), 1000);
    } else {
      console.error(`[Agent] Failed to bind port ${port}: ${err.message}`);
      process.exit(1);
    }
  });
}
listenWithRetry(PORT, '0.0.0.0');

// ─── Heartbeat ─────────────────────────────────────────────
function getLocalIp() {
  const nets = os.networkInterfaces();
  // Prefer Tailscale (100.x.x.x), then private LAN, then fallback
  const candidates = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        candidates.push({ name, address: net.address });
      }
    }
  }
  const tailscale = candidates.find(c => c.address.startsWith('100.'));
  if (tailscale) return tailscale.address;
  const lan = candidates.find(c => c.address.startsWith('192.168.') || c.address.startsWith('10.') || c.address.startsWith('172.'));
  if (lan) return lan.address;
  return candidates[0]?.address || '127.0.0.1';
}

async function sendHeartbeat() {
  try {
    const res = await fetch(`${HUB_URL}/api/devices/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-agent-secret': AGENT_SECRET },
      body: JSON.stringify({
        id: DEVICE_ID, name: DEVICE_NAME,
        platform: process.platform === 'win32' ? 'windows' : process.platform,
        agentPort: PORT,
        localIp: getLocalIp(),
        version: AGENT_VERSION,
        stats: {
          cpu: cachedStats.cpu.usage, ramUsed: cachedStats.ram.used,
          ramTotal: cachedStats.ram.total, ram: cachedStats.ram.pct,
          uptime: cachedStats.uptime
        }
      }),
      timeout: 10000
    });
    if (!res.ok) console.error(`[Agent] Heartbeat rejected: ${res.status}`);
    else console.log(`[Agent] Heartbeat sent — ${new Date().toLocaleTimeString()}`);
  } catch (err) { console.warn(`[Agent] Hub unreachable: ${err.message}`); }
}

// ─── Offline notification ──────────────────────────────────
async function notifyOffline() {
  try {
    await fetch(`${HUB_URL}/api/devices/${DEVICE_ID}/offline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-agent-secret': AGENT_SECRET },
      timeout: 5000
    });
    console.log('[Agent] Notified hub: going offline');
  } catch (_) {}
}

// ─── Auto-updater ──────────────────────────────────────────
let updateInProgress = false;

// Log update activity to a file too — the agent's console output is usually
// swallowed by the app wrapper, so this is how you SEE whether it's pulling.
const UPDATE_LOG = path.join(os.tmpdir(), 'bouchhub-agent-update.log');
function ulog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log('[Agent] ' + msg);
  try { require('fs').appendFileSync(UPDATE_LOG, line + '\n'); } catch (_) {}
}

function restartSelf() {
  const { spawn } = require('child_process');
  if (UNDER_TRAY) {
    ulog('Restarting via tray (exit 42).');
    setTimeout(() => process.exit(42), 400);
    return;
  }
  // Standalone/packaged: relaunch ourselves detached, then exit. The new process
  // may hit the port before we fully release it — the listen retry handles that.
  // ELECTRON_RUN_AS_NODE makes an Electron execPath run the script as plain Node.
  const entry = path.join(ROOT, 'agent.js');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  try {
    const child = spawn(process.execPath, [entry], { detached: true, stdio: 'ignore', env, windowsHide: true });
    child.unref();
    ulog(`Relaunched self (pid ${child.pid}) → ${entry}. Exiting old process.`);
  } catch (e) {
    ulog(`Self-relaunch failed: ${e.message}. Exiting anyway (supervisor/app should respawn).`);
  }
  setTimeout(() => process.exit(0), 600);
}

// Nudge the hub to check for its own updates ("the bot updates the hub"). The
// hub does the guarded work — pull, run tests, deploy or roll back — this just
// keeps it current. Harmless if the hub is mid-restart (call just fails).
async function pokeHubUpdate() {
  try {
    const res = await fetch(`${HUB_URL}/api/hub/update`, {
      method: 'POST',
      headers: { 'x-agent-secret': AGENT_SECRET, 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await res.json().catch(() => ({}));
    if (data && data.status && data.status !== 'up_to_date' && data.status !== 'disabled') {
      ulog(`Hub auto-deploy: ${data.status}${data.target ? ' → ' + String(data.target).slice(0, 7) : ''}`);
    }
  } catch (_) { /* hub not reachable / mid-restart — ignore */ }
}

const { updateDecision } = require('./updateDecision');

async function checkForUpdates(force = false) {
  if (updateInProgress) return { status: 'already_updating' };
  try {
    await git.fetch('origin', 'main');
    // How many commits origin/main is ahead of our HEAD, counted against
    // origin/main itself rather than the current branch's upstream.
    const ahead = Number((await git.raw(['rev-list', '--count', 'HEAD..origin/main'])).trim()) || 0;
    const decision = updateDecision(ahead, force);

    if (!decision.update) {
      if (decision.realign) {
        // On the latest already, but make sure we are actually ON main and
        // tracking it — a stray branch left behind is how this broke. -f resets
        // the working tree (agent files are never hand-edited); -B moves main to
        // origin/main and switches to it, and the stray branch's ref is kept, so
        // none of its commits are lost.
        await git.raw(['checkout', '-f', '-B', 'main', 'origin/main']);
        ulog('Already up to date; realigned onto main.');
        return { status: 'up_to_date', realigned: true };
      }
      try { require('fs').appendFileSync(UPDATE_LOG, `[${new Date().toISOString()}] up to date\n`); } catch (_) {}
      return { status: 'up_to_date' };
    }

    {
      ulog(`Update available (${ahead} commit(s) behind origin/main) in ${ROOT}. Pulling…`);
      updateInProgress = true;
      // Land on main, tracking origin/main, at the latest commit — whatever
      // branch we were on. -f discards any working-tree changes (agent files
      // should never be manually edited); the stray branch's ref survives.
      await git.raw(['checkout', '-f', '-B', 'main', 'origin/main']);
      // Reinstall deps, but NEVER let a dep-install hiccup block the restart —
      // the code update is what matters; deps rarely change for the agent.
      await new Promise((resolve) => {
        exec('npm install --prefix ' + JSON.stringify(ROOT), { cwd: ROOT, windowsHide: true, timeout: 180000 }, (err) => {
          if (err) ulog(`npm install warning (continuing to restart): ${err.message}`);
          resolve();
        });
      });
      ulog('Update applied. Restarting…');
      restartSelf();
      return { status: 'updated' };
    }
  } catch (err) {
    updateInProgress = false;
    ulog(`Update check FAILED: ${err.message}  (git ROOT=${ROOT})`);
    return { status: 'error', error: err.message };
  }
}

// ─── Shutdown ──────────────────────────────────────────────
async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n[Agent] Received ${signal}, shutting down...`);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (updateTimer) clearInterval(updateTimer);
  if (statsTimer) clearInterval(statsTimer);
  await notifyOffline();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP', () => shutdown('SIGHUP'));

if (process.platform === 'win32') {
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => shutdown('SIGINT'));
}

// ─── Start ─────────────────────────────────────────────────
async function start() {
  console.log('\n╔════════════════════════════════════╗');
  console.log('║       BouchHub Agent v2.0          ║');
  console.log('╠════════════════════════════════════╣');
  console.log(`║  Device: ${DEVICE_NAME.padEnd(26)}║`);
  console.log(`║  Hub:    ${HUB_URL.substring(0, 26).padEnd(26)}║`);
  console.log(`║  Port:   ${String(PORT).padEnd(26)}║`);
  console.log('╚════════════════════════════════════╝\n');

  // Startup breadcrumb in the update log — after an auto-update+restart this new
  // marker appearing proves the fresh code is actually running.
  ulog(`Agent v${AGENT_VERSION} started — build marker: auto-update-test-1`);

  console.log('[Agent] Collecting initial stats...');
  try {
    await Promise.race([
      collectStats(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('stats timeout')), 10000))
    ]);
  } catch (e) {
    console.warn('[Agent] Initial stats collection skipped:', e.message);
  }

  await sendHeartbeat();
  heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL);
  statsTimer = setInterval(collectStats, STATS_INTERVAL);
  // Slower than the heartbeat on purpose: the hub restarting after a deploy is
  // normal and must not look like an outage.
  setInterval(() => { checkHub().catch(() => {}); }, Number(process.env.HUB_WATCHDOG_MS || 60000)).unref?.();

  const bothUpdateChecks = () => { checkForUpdates(); pokeHubUpdate(); };
  setTimeout(() => {
    bothUpdateChecks();
    updateTimer = setInterval(bothUpdateChecks, UPDATE_CHECK_INTERVAL);
  }, 60 * 1000);

  console.log('[Agent] Running. Press Ctrl+C to stop.');
}

start().catch(err => {
  console.error('[Agent] Fatal error:', err.message);
  process.exit(1);
});




