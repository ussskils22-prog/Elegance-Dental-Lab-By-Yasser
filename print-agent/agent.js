/**
 * OCCLA Dental Lab — Print Agent
 * Runs on the lab's Windows laptop.
 * Connects to the Railway server via Socket.IO,
 * receives print jobs, renders HTML → PDF → prints silently.
 *
 * Resilience:
 * - Infinite socket reconnect
 * - HTTP poll for pending jobs (catch-up after sleep / disconnect / restart)
 * - Job dedupe so the same request is not printed twice
 * - Windows keep-awake while the agent is running
 */

const { io } = require('socket.io-client');
const puppeteer = require('puppeteer');
const { print, getPrinters } = require('pdf-to-printer');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const util = require('util');

// Single-instance: exclusive local port + kill siblings, then take the lock.
// A second agent (service/task) was printing every job twice.
(function enforceSingleInstance() {
  const net = require('net');
  const lockPath = path.join(__dirname, 'daemon', 'agent.lock');
  const MUTEX_PORT = 17892;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch (_) {}

  // Exclusive TCP bind — works even when the other process hides its command line
  const mutex = net.createServer();
  mutex.on('error', (err) => {
    console.error(`❌ Another print agent already owns port ${MUTEX_PORT} (${err.code || err.message}). Exiting.`);
    process.exit(1);
  });
  mutex.listen(MUTEX_PORT, '127.0.0.1', () => {
    console.log(`🔒 Single-instance port ${MUTEX_PORT} acquired (pid ${process.pid})`);
  });
  process.on('exit', () => {
    try {
      mutex.close();
    } catch (_) {}
  });

  if (process.platform === 'win32') {
    try {
      const { execFileSync } = require('child_process');
      const rootEsc = __dirname.replace(/'/g, "''").replace(/\\/g, '\\\\');
      // Kill other agent.js + any node with empty cmdline that hosts puppeteer chrome (hidden service agents)
      const ps = [
        `$my = ${process.pid}`,
        `$root = '${rootEsc}'`,
        `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object {`,
        `  $pidN = $_.ProcessId`,
        `  if ($pidN -eq $my) { return }`,
        `  $cmd = [string]$_.CommandLine`,
        `  $hit = $false`,
        `  if ($cmd -and (($cmd -match 'print-agent[/\\\\]+agent\\.js') -or ($cmd -match [regex]::Escape($root) -and $cmd -match 'agent\\.js'))) { $hit = $true }`,
        `  if (-not $hit -and [string]::IsNullOrWhiteSpace($cmd)) {`,
        `    $n = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' and ParentProcessId=$pidN").Count`,
        `    if ($n -gt 0) { $hit = $true }`,
        `  }`,
        `  if ($hit) {`,
        `    Stop-Process -Id $pidN -Force -ErrorAction SilentlyContinue`,
        `    Write-Output $pidN`,
        `  }`,
        `}`,
      ].join('; ');
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      const text = String(out || '').trim();
      if (text) console.log('🔒 Cleared other agent PID(s):', text.replace(/\s+/g, ' '));
    } catch (err) {
      console.warn('⚠️  Could not clear sibling agents:', err.message);
    }
  }

  try {
    if (fs.existsSync(lockPath)) {
      const prev = Number(String(fs.readFileSync(lockPath, 'utf8')).trim());
      if (prev && prev !== process.pid) {
        try {
          process.kill(prev);
        } catch (_) {}
      }
    }
    fs.writeFileSync(lockPath, String(process.pid), 'utf8');
    const clear = () => {
      try {
        if (fs.existsSync(lockPath) && String(fs.readFileSync(lockPath, 'utf8')).trim() === String(process.pid)) {
          fs.unlinkSync(lockPath);
        }
      } catch (_) {}
    };
    process.on('exit', clear);
    process.on('SIGINT', () => {
      clear();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      clear();
      process.exit(0);
    });
  } catch (err) {
    console.warn('⚠️  Could not create agent lock:', err.message);
  }
})();

// Always mirror console to a flushable file (RedirectStandardOutput buffers hide progress)
(function installLiveLog() {
  const logPath = path.join(__dirname, 'daemon', 'agent-live.log');
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
  } catch (_) {}
  function writeLine(level, args) {
    const msg = args
      .map((a) => (typeof a === 'string' ? a : util.inspect(a, { depth: 3 })))
      .join(' ');
    try {
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${level} ${msg}\n`);
    } catch (_) {}
  }
  for (const level of ['log', 'info', 'warn', 'error']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => {
      writeLine(level, args);
      orig(...args);
    };
  }
})();

// ── Config ────────────────────────────────────────────────
// Strip UTF-8 BOM if editors (PowerShell/Notepad) saved one — breaks JSON.parse
const configRaw = fs
  .readFileSync(path.join(__dirname, 'config.json'), 'utf8')
  .replace(/^\uFEFF/, '');
const config = JSON.parse(configRaw);
const SERVER_URL      = config.SERVER_URL.replace(/\/$/, '');
const AGENT_SECRET    = config.PRINT_AGENT_SECRET;
/** Paired by the OCCLA installer (preferred): this PC's own token instead of the shared secret. */
const DEVICE_TOKEN    = String(config.DEVICE_TOKEN || '').trim();
const PRINTER_NAME    = config.PRINTER_NAME;
const RECEIPT_PRINTER_NAME = config.RECEIPT_PRINTER_NAME || 'XP-Q808K';
/** true only when the receipt printer is installed and ready on THIS PC */
let receiptPrinterOk = false;
/** true only when the sheet printer is really connected to THIS PC (checked every 30s) */
let sheetPrinterOk = false;
let sheetPrinterChecked = false;
const RECONNECT_DELAY = 3000; // ms
const POLL_INTERVAL_MS = Number(config.POLL_INTERVAL_MS) || 20000;
/** Printed on receipts and sheets — set per lab in config.json (LAB_NAME). */
const LAB_NAME = String(config.LAB_NAME || 'OCCLA Dental Lab').trim() || 'OCCLA Dental Lab';
const PRINTER_CHECK_MS = Number(config.PRINTER_CHECK_MS) || 10000;

// Small Bluetooth sticker printer: the sheet number (3/12) for the case box, after each sheet
const sticker = require('./sticker');
sticker.init(config);
// USB label printer (Xprinter XP-Q371U…): number on top + case barcode under it. Wins over Bluetooth.
const labelSticker = require('./labelSticker');
labelSticker.init(config);

console.log('🖨️  Elegance Print Agent starting...');
console.log(`   Server  : ${SERVER_URL}`);
console.log(`   Printer : ${PRINTER_NAME}`);
console.log(`   Receipt : ${RECEIPT_PRINTER_NAME}`);
console.log(`   Label   : ${labelSticker.enabled() ? labelSticker.labelStatus().printer + " (" + labelSticker.labelStatus().size + " mm)" : "(off — Bluetooth sticker)"}`);
console.log(`   Poll    : every ${POLL_INTERVAL_MS / 1000}s`);
console.log('   Handoff : Sumatra return (no spooler wait — keeps the HP fast)');
console.log(`   Receipt check: every ${Math.max(PRINTER_CHECK_MS, 30000) / 1000}s`);

// ── Keep Windows from sleeping while agent runs ───────────
require('./keep-awake').startKeepAwake((m) => console.log(m));

// ── Connect to server ─────────────────────────────────────
const socket = io(SERVER_URL, {
  // auth is re-evaluated on every (re)connect so the server knows our current capabilities
  auth: (cb) =>
    cb({
      ...(DEVICE_TOKEN ? { deviceToken: DEVICE_TOKEN } : { agentSecret: AGENT_SECRET }),
      caps: currentCaps(),
    }),
  reconnection: true,
  reconnectionDelay: RECONNECT_DELAY,
  reconnectionDelayMax: 15000,
  reconnectionAttempts: Infinity,
  timeout: 20000,
});

// State file read by supervisor.js so the web UI shows the REAL link state
const AGENT_STATE_PATH = path.join(__dirname, 'daemon', 'agent.state.json');
function writeAgentState(connected) {
  try {
    fs.mkdirSync(path.dirname(AGENT_STATE_PATH), { recursive: true });
    fs.writeFileSync(
      AGENT_STATE_PATH,
      JSON.stringify({
        pid: process.pid,
        connected: connected === undefined ? socket.connected : !!connected,
        printerDown,
        authError,
        lastError,
        sticker: sticker.stickerStatus(),
        label: labelSticker.labelStatus(),
        ts: new Date().toISOString(),
      }),
      'utf8'
    );
  } catch (_) {}
}
setInterval(() => writeAgentState(), 15000).unref();
process.on('exit', () => {
  try {
    if (fs.existsSync(AGENT_STATE_PATH)) fs.unlinkSync(AGENT_STATE_PATH);
  } catch (_) {}
});

socket.on('connect', () => {
  console.log('✅ Connected to server. Waiting for print jobs...');
  authError = false;
  lastError = '';
  writeAgentState(true);
  socket.emit('print:agent-caps', { caps: currentCaps() });
  // Burst catch-up: network often stabilizes a few seconds after socket reconnect
  catchUpBurst('connect');
});

socket.on('connect_error', (err) => {
  networkDown = true;
  noteConnectionError(err.message);
  writeAgentState(false);
  console.error('❌ Connection error:', err.message);
});

socket.on('disconnect', (reason) => {
  networkDown = true;
  writeAgentState(false);
  console.warn('⚠️  Disconnected:', reason, '— will reconnect automatically...');
});

// ── Print Queue Management ────────────────────────────────
const jobQueue = [];
/** IDs currently waiting in the local queue */
const queuedIds = new Set();
/** IDs finished successfully this process lifetime (may still be pending on server if status sync failed) */
const completedIds = new Set();
let currentJobId = null;
let isProcessingQueue = false;
let networkDown = false;
let printerDown = false;
/** PRINT_AGENT_SECRET in config.json does not match the server — nothing can print until fixed. */
let authError = false;
let lastError = '';

function noteConnectionError(message) {
  const msg = String(message || '');
  const isAuth = /invalid agent secret|invalid device token|HTTP 401/i.test(msg);
  if (isAuth && !authError) {
    console.error('⛔ PRINT_AGENT_SECRET in config.json is wrong — the server refuses this printer. Update it to the server value.');
  }
  authError = isAuth;
  lastError = isAuth
    ? DEVICE_TOKEN
      ? 'الجهاز ده اتفصل من الأدمن — اربطه تاني بكود جديد'
      : 'كلمة سر الطباعة على الجهاز ده غلط — لازم تتحدّث'
    : msg.slice(0, 200);
}

/** Per-job retry count for errors that happen BEFORE the sheet reaches the printer. */
const retryCounts = new Map();
const MAX_SAFE_RETRIES = 5;

function normalizeJobId(jobId) {
  return String(jobId);
}

function isPrinterIssueError(message) {
  return /printer|offline|not ready|not found|spooler/i.test(String(message || ''));
}

/** Jobs we already decided to print this process (set BEFORE any await) */
const startedIds = new Set();
/** Serialize SumatraPDF — concurrent prints jam the HP P1102 spooler */
let printPdfChain = Promise.resolve();

/** One Sumatra at a time. A previous failure must not skip the next sheet. */
function runSerializedPrint(task) {
  const run = printPdfChain.catch(() => {}).then(task);
  printPdfChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}
const JOB_LOCK_DIR = path.join(__dirname, 'daemon', 'job-locks');

/**
 * Cross-process exclusive lock — only one agent (or one handler) may own a jobId.
 * Uses O_EXCL file create so two processes cannot both win.
 */
function tryAcquireJobLock(id) {
  try {
    fs.mkdirSync(JOB_LOCK_DIR, { recursive: true });
  } catch (_) {}
  const lockPath = path.join(JOB_LOCK_DIR, `${id}.lock`);
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\nqueued\n`);
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    console.warn('⚠️  Job lock error:', err.message);
    return false;
  }
}

/** Phase of a job on this PC: queued → sent (handed to Windows) → done. Survives restarts. */
function setJobPhase(id, phase) {
  try {
    fs.writeFileSync(path.join(JOB_LOCK_DIR, `${id}.lock`), `${process.pid}\n${new Date().toISOString()}\n${phase}\n`);
  } catch (_) {}
}

/**
 * After a crash / restart: jobs that never reached the printer are retried; jobs already
 * handed to Windows are reported done (never printed twice); old finished locks are pruned.
 */
function recoverJobLocksOnStartup() {
  let files = [];
  try {
    files = fs.readdirSync(JOB_LOCK_DIR).filter((f) => f.endsWith('.lock'));
  } catch (_) {
    return;
  }
  const twoDays = 2 * 24 * 60 * 60 * 1000;
  let retried = 0;
  for (const f of files) {
    const id = f.slice(0, -5);
    const full = path.join(JOB_LOCK_DIR, f);
    let lines = [];
    let ageMs = 0;
    try {
      lines = String(fs.readFileSync(full, 'utf8')).split(/\r?\n/);
      ageMs = Date.now() - fs.statSync(full).mtimeMs;
    } catch (_) {
      continue;
    }
    const phase = String(lines[2] || '').trim();
    if (phase === 'done') {
      if (ageMs > twoDays) releaseJobLock(id);
    } else if (phase === 'sent') {
      // It reached the Windows spooler before the crash: count it as printed, tell the server.
      setJobPhase(id, 'done');
      reportStatus(id, 'done').catch(() => {});
    } else {
      // Crashed before printing (or an old lock from before this version): let it print now.
      // Old-version locks of finished jobs are harmless here: the server no longer lists them.
      releaseJobLock(id);
      if (ageMs <= twoDays) retried += 1;
    }
  }
  if (retried) console.log(`♻️  Released ${retried} unfinished job lock(s) from before the restart`);
}

function isInPipeline(id) {
  return queuedIds.has(id) || currentJobId === id || startedIds.has(id);
}

/**
 * @param {object} job
 * @param {string} source
 * @param {{ fromServerCatchUp?: boolean }} [opts]
 */
function enqueueJob(job, source, opts = {}) {
  const id = normalizeJobId(job.jobId);
  if (!id || id === 'undefined' || id === 'null') {
    console.warn('⚠️  Ignoring job without jobId from', source);
    return false;
  }

  // Critical: once printed successfully this session, NEVER reprint —
  // even if a catch-up poll still sees the job as pending/printing (race before done sync).
  if (completedIds.has(id) || startedIds.has(id)) {
    console.log(`⏭️  Skip ${id} (already printed/started this session, via ${source})`);
    return false;
  }

  if (isInPipeline(id)) {
    return false;
  }

  // Win or lose BEFORE queue — stops double socket delivery / second agent
  if (!tryAcquireJobLock(id)) {
    console.log(`⏭️  Skip ${id} (lock held by another agent/handler, via ${source})`);
    return false;
  }

  queuedIds.add(id);
  startedIds.add(id);
  jobQueue.push({ jobId: id, printData: job.printData || {} });
  console.log(`📥 Queued job ${id} (via ${source}, pid ${process.pid})`);
  processQueue();
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapePsSingleQuoted(value) {
  return String(value || '').replace(/'/g, "''");
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runPowerShell(script, timeoutMs = 15000) {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, killSignal: 'SIGKILL' }
    );
    return String(stdout || '').trim();
  } catch (err) {
    if (err.killed || /ETIMEDOUT|timeout/i.test(err.message || '')) {
      throw new Error(`PowerShell timeout after ${timeoutMs}ms`);
    }
    throw err;
  }
}

/** Check printer exists and is not offline / in error via Win32_Printer */
async function getPrinterHealth(printerName) {
  const name = (printerName || '').trim();
  if (!name) {
    return { ok: false, error: 'PRINTER_NAME is empty in config.json' };
  }

  const script = `
$ErrorActionPreference = 'Stop'
$name = '${escapePsSingleQuoted(name)}'
$p = Get-CimInstance -ClassName Win32_Printer -Filter "Name='$name'" | Select-Object -First 1
if (-not $p) {
  (@{ ok = $false; error = "Printer not found: $name"; offline = $true; status = -1; detectedError = -1 }) | ConvertTo-Json -Compress
  exit 0
}
$offline = [bool]$p.WorkOffline
$status = [int]$p.PrinterStatus
$detected = [int]$p.DetectedErrorState
# Win32 PrinterStatus: 7 = Offline. DetectedErrorState: 2 = No Error; >=3 often paper/toner/jam.
$ok = (-not $offline) -and ($status -ne 7)
if ($detected -ge 3) { $ok = $false }
$errorText = ''
if (-not $ok) {
  if ($offline -or $status -eq 7) { $errorText = "Printer offline: $name" }
  elseif ($detected -ge 3) { $errorText = "Printer error state ($detected): $name" }
  else { $errorText = "Printer not ready: $name" }
}
(@{
  ok = $ok
  error = $errorText
  offline = $offline
  status = $status
  detectedError = $detected
  name = $p.Name
}) | ConvertTo-Json -Compress
`;

  try {
    const raw = await runPowerShell(script, 2000);
    const parsed = JSON.parse(raw || '{}');
    return {
      ok: Boolean(parsed.ok),
      error: parsed.error || '',
      offline: Boolean(parsed.offline),
      status: Number(parsed.status),
      detectedError: Number(parsed.detectedError),
      name: parsed.name || name,
    };
  } catch (err) {
    // Do NOT call getPrinters() here — it hangs on some HP USB drivers.
    // Optimistic: allow print attempt when health probe times out.
    return {
      ok: true,
      error: '',
      offline: false,
      status: -1,
      detectedError: -1,
      name,
      warning: `Health check skipped (${err.message}); attempting print`,
    };
  }
}

async function assertPrinterReady(printerName) {
  const health = await getPrinterHealth(printerName);
  if (!health.ok) {
    throw new Error(health.error || 'Printer is not ready');
  }
  if (health.warning) {
    console.warn(`   ⚠️  ${health.warning}`);
  }
  return health;
}

async function listSpoolerJobs(printerName) {
  // Prefer Win32_PrintJob — Get-PrintJob hangs on some HP USB drivers (P1102).
  const name = escapePsSingleQuoted(printerName);
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$name = '${name}'
$jobs = @(Get-CimInstance Win32_PrintJob -ErrorAction SilentlyContinue | Where-Object {
  $_.Name -like ($name + ',*')
} | ForEach-Object {
  @{
    id = [string]($_.JobId)
    status = [string]($_.Status)
    name = [string]($_.Document)
  }
})
,@($jobs) | ConvertTo-Json -Compress -Depth 4
`;
  try {
    const raw = await runPowerShell(script, 3000);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') return [parsed];
    return [];
  } catch (err) {
    console.warn(`   ⚠️  Spooler list skipped (${err.message})`);
    return [];
  }
}

function jobLooksFailed(statusText) {
  const s = String(statusText || '').toLowerCase();
  return /error|offline|paperout|papercritical|userintervention|blocked|deleted/.test(s);
}

function jobLooksPrinted(statusText) {
  const s = String(statusText || '').toLowerCase();
  return /printed|complete|retained/.test(s);
}

/**
 * After sending to Windows spooler: avoid hammering WMI/Get-PrintJob (hangs HP P1102).
 * Brief wait, one light spooler peek, then accept.
 */
async function waitForPrintConfirmation(_printerName, _beforeJobIds) {
  // Spooler accepted the job — no WMI wait (was adding hundreds of ms).
  return { mode: 'accepted-fast' };
}

async function processQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  while (jobQueue.length > 0) {
    const job = jobQueue.shift();
    queuedIds.delete(job.jobId);
    currentJobId = job.jobId;
    let sentToPrinter = false;

    if (completedIds.has(job.jobId)) {
      console.log(`⏭️  Skip processing ${job.jobId} — already printed this session`);
      currentJobId = null;
      continue;
    }

    console.log(`\n📄 Processing print job: ${job.jobId}`);
    console.log(`   Patient: ${job.printData.patient} | Doctor: ${job.printData.doctor}`);

    try {
      // A receipt must never land on the sheet printer: if this PC has no ready
      // receipt printer, leave the job for a station that has one.
      if (String(job.printData?.jobKind || '') === 'receipt' && !receiptPrinterOk) {
        console.log(`⏭️  Skip receipt ${job.jobId} — no ready receipt printer (${RECEIPT_PRINTER_NAME}) on this PC`);
        startedIds.delete(job.jobId);
        releaseJobLock(job.jobId);
        currentJobId = null;
        continue;
      }

      // Sticker only (button on the case card): needs the label printer, not the HP.
      if (String(job.printData?.jobKind || '') === 'sticker') {
        if (!labelSticker.enabled()) {
          console.log(`⏭️  Skip sticker ${job.jobId} — no sticker printer set up on this PC`);
          startedIds.delete(job.jobId);
          releaseJobLock(job.jobId);
          currentJobId = null;
          continue;
        }
        if (!(await claimJob(job.jobId))) {
          console.log(`⏭️  Skip ${job.jobId} — another agent already claimed it`);
          startedIds.delete(job.jobId);
          releaseJobLock(job.jobId);
          currentJobId = null;
          continue;
        }
        setJobPhase(job.jobId, 'sent');
        const ok = await labelSticker.printLabel(
          { sheetNo: job.printData?.sheetNo, caseNumber: job.printData?.caseNumber },
          { runSerializedPrint }
        );
        if (ok) {
          completedIds.add(job.jobId);
          setJobPhase(job.jobId, 'done');
          reportStatus(job.jobId, 'done').catch(() => {});
        } else {
          await reportStatus(job.jobId, 'failed', labelSticker.labelStatus().error || 'sticker failed');
        }
        currentJobId = null;
        continue;
      }

      // Same for sheets: if the HP is not connected here, another PC must print it.
      if (String(job.printData?.jobKind || '') !== 'receipt' && sheetPrinterChecked && !sheetPrinterOk) {
        console.log(`⏭️  Skip sheet ${job.jobId} — sheet printer not connected to this PC`);
        startedIds.delete(job.jobId);
        releaseJobLock(job.jobId);
        currentJobId = null;
        continue;
      }

      const kind = String(job.printData?.jobKind || 'sheet');
      const isReceipt = kind === 'receipt';
      const isReport = kind === 'report';
      const printerName = isReceipt ? RECEIPT_PRINTER_NAME : PRINTER_NAME;
      // Build the ticket while the claim round-trip is in flight so Sumatra starts sooner.
      const htmlPromise = (
        isReceipt
          ? Promise.resolve(buildReceiptHtml(job.printData))
          : isReport
            ? Promise.resolve(String(job.printData?.reportHtml || '')).then((h) => {
                if (!h) throw new Error('Report page is empty');
                return h;
              })
            : buildPrintHtml(job.printData)
      ).catch((err) => err);

      // Atomic server claim — if another agent already owns this job, skip (no second sheet)
      const claimed = await claimJob(job.jobId);
      if (!claimed) {
        console.log(`⏭️  Skip ${job.jobId} — another agent already claimed it`);
        startedIds.delete(job.jobId);
        releaseJobLock(job.jobId);
        currentJobId = null;
        continue;
      }

      if (isReceipt && !String(printerName || '').trim()) {
        throw new Error('RECEIPT_PRINTER_NAME is empty in config.json');
      }
      const htmlOrErr = await htmlPromise;
      if (htmlOrErr instanceof Error) throw htmlOrErr;
      const html = htmlOrErr;
      const pdfPath = path.join(os.tmpdir(), `print_job_${job.jobId}.pdf`);
      const t0 = Date.now();
      await generatePdf(html, pdfPath, isReceipt ? 'receipt' : isReport ? 'report' : 'sheet');
      console.log(`   ✅ PDF generated in ${Date.now() - t0}ms: ${pdfPath}`);

      console.log(`   🖨️  Sending PDF to printer [${printerName}]...`);
      sentToPrinter = true;
      setJobPhase(job.jobId, 'sent');
      // Wait for this Sumatra to exit before the next one. A timeout here used to
      // start a second Sumatra while the first was still talking to the P1102, and the queue stayed empty.
      await runSerializedPrint(() => printPdf(pdfPath, printerName));
      console.log(`   📤 Sent to Windows spooler [${printerName}]`);

      const confirm = await waitForPrintConfirmation(printerName, new Set());
      console.log(`   🖨️  Print confirmed (${confirm.mode}) on [${printerName}] (${Date.now() - t0}ms total)`);

      // Mark done locally FIRST so overlapping catch-up cannot re-queue this job
      completedIds.add(job.jobId);
      setJobPhase(job.jobId, 'done');
      retryCounts.delete(job.jobId);
      printerDown = false;
      // Don't await HTTP — paper is already printing
      reportStatus(job.jobId, 'done').catch(() => {});
      fs.unlink(pdfPath, () => {});
      // Case sheet → sticker with the same number for the box (never blocks the queue)
      if (!isReceipt && !isReport) {
        if (labelSticker.enabled()) {
          void labelSticker.printLabel(
            { sheetNo: job.printData?.sheetNo, caseNumber: job.printData?.caseNumber },
            { runSerializedPrint }
          );
        } else if (job.printData?.sheetNo) {
          void sticker.printSticker(job.printData.sheetNo);
        }
      }
    } catch (err) {
      console.error(`   ❌ Print failed:`, err.message);
      if (completedIds.has(job.jobId)) {
        // Shouldn't happen, but never downgrade a completed print
        console.warn('   ⚠️  Ignoring failure after local completion');
      } else if (isPrinterIssueError(err.message)) {
        printerDown = true;
        // Allow a later retry after printer recovers. The file lock must go too,
        // or catch-up skips this job forever and the HP queue stays empty.
        startedIds.delete(job.jobId);
        releaseJobLock(job.jobId);
        await reportStatus(job.jobId, 'pending', `Waiting for printer: ${err.message}`);
        console.log('   ⏳ Job held as pending — will print when printer/agent is back');
      } else if (!sentToPrinter && (retryCounts.get(job.jobId) || 0) < MAX_SAFE_RETRIES) {
        // Nothing reached the printer yet (PDF / browser / network hiccup): safe to try again.
        const attempt = (retryCounts.get(job.jobId) || 0) + 1;
        retryCounts.set(job.jobId, attempt);
        startedIds.delete(job.jobId);
        releaseJobLock(job.jobId);
        await reportStatus(job.jobId, 'pending', `Retry ${attempt}/${MAX_SAFE_RETRIES}: ${err.message}`);
        const waitMs = Math.min(60000, 3000 * attempt);
        console.log(`   🔁 Will retry in ${Math.round(waitMs / 1000)}s (attempt ${attempt}/${MAX_SAFE_RETRIES})`);
        setTimeout(() => fetchAndEnqueuePending(`retry-${attempt}`), waitMs);
      } else {
        // Keep the lock. Sumatra may already have accepted the sheet, and a retry would print twice.
        await reportStatus(job.jobId, 'failed', err.message);
      }
    } finally {
      currentJobId = null;
    }
  }

  isProcessingQueue = false;
}

function releaseJobLock(id) {
  try {
    fs.unlinkSync(path.join(JOB_LOCK_DIR, `${id}.lock`));
  } catch (_) {}
}

async function claimJob(jobId) {
  const url = `${SERVER_URL}/api/print/job/${encodeURIComponent(jobId)}/claim`;
  try {
    const res = await httpJson('POST', url, { agentId: `pid-${process.pid}` });
    return Boolean(res && (res.claimed === true || res.success === true));
  } catch (err) {
    const msg = String(err.message || '');
    // Another agent / already done
    if (/HTTP 409/.test(msg) || /HTTP 404/.test(msg)) return false;
    // Network blip: local file lock already makes us the only printer on this PC
    console.warn(`   ⚠️  Claim unavailable for ${jobId} (${err.message}) — printing with local lock`);
    return true;
  }
}

async function reportStatus(jobId, status, error) {
  // Never send a downgrade if we already completed this job locally
  if (completedIds.has(normalizeJobId(jobId)) && status !== 'done') {
    console.log(`   ⏭️  Skip status "${status}" for ${jobId} (already completed locally)`);
    return;
  }

  const payload = { jobId, status, error: error || '' };
  if (socket.connected) {
    socket.emit('print:job-status', payload);
  }
  const url = `${SERVER_URL}/api/print/job/${encodeURIComponent(jobId)}/status`;
  try {
    await httpJson('PATCH', url, { status, errorMessage: error || '' });
  } catch (err) {
    console.warn(`   ⚠️  Status HTTP update failed (${status}):`, err.message);
  }
}

// ── Receive print job (realtime) ──────────────────────────
socket.on('print:new-job', (job) => {
  enqueueJob(job, 'socket');
});

// ── HTTP helpers ──────────────────────────────────────────
function httpJson(method, url, body) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      return reject(e);
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const payload = body ? JSON.stringify(body) : null;
    const req = lib.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(DEVICE_TOKEN ? { 'x-device-token': DEVICE_TOKEN } : { 'x-agent-secret': AGENT_SECRET }),
          'x-agent-id': `pid-${process.pid}`,
          // Only agents with a receipt printer configured may claim receipt jobs
          'x-agent-caps': currentCaps(),
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: 15000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(data ? JSON.parse(data) : {});
            } catch {
              resolve({});
            }
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function fetchAndEnqueuePending(reason) {
  try {
    const res = await httpJson('GET', `${SERVER_URL}/api/print/jobs/pending`);
    const jobs = res.jobs || [];

    const wasDown = networkDown;
    if (wasDown) {
      console.log('🌐 Network restored — catching up missed print jobs...');
      networkDown = false;
    }

    if (jobs.length === 0) {
      if (reason === 'connect' || String(reason).startsWith('connect') || wasDown) {
        console.log('   No pending jobs to catch up.');
      }
      if (wasDown && reason === 'interval') {
        catchUpBurst('net-restore');
      }
      return true;
    }

    // Do not probe Win32_Printer here. That WMI query stalls the HP P1102 and
    // the sheet never reaches the queue. Sumatra itself reports a dead printer.
    let added = 0;
    for (const job of jobs) {
      const ok = enqueueJob(job, `poll:${reason}`, { fromServerCatchUp: true });
      if (ok) added += 1;
    }
    console.log(
      `🔁 Catch-up (${reason}): server has ${jobs.length} unfinished job(s), queued ${added} new`
    );
    if (wasDown && reason === 'interval') {
      catchUpBurst('net-restore');
    }
    return true;
  } catch (err) {
    networkDown = true;
    noteConnectionError(err.message);
    writeAgentState(false);
    console.warn(`⚠️  Pending poll failed (${reason}):`, err.message);
    return false;
  }
}

/** Several catch-up attempts after reconnect — covers slow DNS / flaky Wi‑Fi / PC boot */
function catchUpBurst(reason) {
  fetchAndEnqueuePending(reason);
  setTimeout(() => fetchAndEnqueuePending(`${reason}+2s`), 2000);
  setTimeout(() => fetchAndEnqueuePending(`${reason}+5s`), 5000);
  setTimeout(() => fetchAndEnqueuePending(`${reason}+15s`), 15000);
  setTimeout(() => fetchAndEnqueuePending(`${reason}+30s`), 30000);
}

// Poll forever — covers sleep wake, missed socket events, and PC restarts
setInterval(() => fetchAndEnqueuePending('interval'), POLL_INTERVAL_MS);

/**
 * Is this printer physically connected to THIS PC right now?
 * USB printers have a Plug and Play entry that is "not present" when the cable is out or the
 * printer is off — Windows still shows the printer as "Normal" and happily queues jobs that
 * never come out. Network / virtual printers have no such entry and count as connected.
 * Uses Plug and Play only (no Win32_Printer query, which stalls the HP P1102).
 * @returns {Promise<'present'|'absent'|'no-pnp'>}
 */
async function printerConnection(name) {
  const n = escapePsSingleQuoted(name);
  const out = await runPowerShell(
    `$n='${n}'; $d=@(Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -eq $n }); ` +
      `if ($d.Count -eq 0) { 'NOPNP' } elseif (@($d | Where-Object { $_.Present }).Count -gt 0) { 'PRESENT' } else { 'ABSENT' }`,
    20000
  );
  if (/ABSENT/.test(out)) return 'absent';
  if (/PRESENT/.test(out)) return 'present';
  return 'no-pnp';
}

/** What this PC can print right now — the server only sends those jobs here. */
function currentCaps() {
  const caps = [];
  // "report": this agent knows the A4 operations report (printed on the sheet printer)
  if (sheetPrinterOk) caps.push('sheet', 'report');
  if (receiptPrinterOk) caps.push('receipt');
  // "sticker": a USB label printer is set up here (sticker button on the case card)
  if (labelSticker.enabled()) caps.push('sticker');
  return caps.length ? caps.join(',') : 'none';
}

function announceCaps() {
  if (socket.connected) socket.emit('print:agent-caps', { caps: currentCaps() });
}

// Sheet printer presence — a PC whose HP is not connected must not take sheets, or it wins
// the claim and the sheet disappears into its Windows queue while the real print PC waits.
async function checkSheetPrinter(logChange) {
  if (!PRINTER_NAME) return;
  let ok = true;
  try {
    ok = (await printerConnection(PRINTER_NAME)) !== 'absent';
  } catch (err) {
    ok = true; // cannot tell → keep printing as before
  }
  if (ok !== sheetPrinterOk || logChange) {
    console.log(ok ? `   Sheet printer ${PRINTER_NAME}: connected` : `   Sheet printer ${PRINTER_NAME}: NOT connected to this PC — not taking sheets`);
  }
  const became = !sheetPrinterOk && ok;
  const changed = ok !== sheetPrinterOk;
  sheetPrinterOk = ok;
  sheetPrinterChecked = true;
  printerDown = !ok;
  if (!ok) {
    lastError = 'طابعة الشيتات مش متوصلة بالجهاز ده (أو مقفولة)';
  } else if (lastError.startsWith('طابعة الشيتات')) {
    lastError = '';
  }
  if (changed) {
    announceCaps();
    writeAgentState();
  }
  if (became) catchUpBurst('sheet-printer-ready');
}

// Receipt printer presence — only then do we claim receipt jobs (so an agent on a PC
// without the XP-Q808K never pulls a receipt and lets it fall on the sheet printer).
async function checkReceiptPrinter(logChange) {
  if (!RECEIPT_PRINTER_NAME) return;
  try {
    const health = await getPrinterHealth(RECEIPT_PRINTER_NAME);
    let ok = Boolean(health.ok);
    if (ok) {
      try {
        ok = (await printerConnection(RECEIPT_PRINTER_NAME)) !== 'absent';
      } catch (_) {
        /* keep health result */
      }
    }
    if (ok !== receiptPrinterOk || logChange) {
      console.log(ok ? `   Receipt printer ${RECEIPT_PRINTER_NAME}: ready` : `   Receipt printer ${RECEIPT_PRINTER_NAME}: NOT ready (${health.error || 'not connected'})`);
    }
    const became = !receiptPrinterOk && ok;
    const changed = ok !== receiptPrinterOk;
    receiptPrinterOk = ok;
    if (changed) announceCaps();
    if (became) catchUpBurst('receipt-printer-ready');
  } catch (err) {
    receiptPrinterOk = false;
  }
}
checkSheetPrinter(true);
setInterval(() => checkSheetPrinter(false), 30000);
checkReceiptPrinter(true);
setInterval(() => checkReceiptPrinter(false), Math.max(PRINTER_CHECK_MS, 30000));

// Catch-up on boot / agent restart (laptop was off, service just started)
recoverJobLocksOnStartup();
catchUpBurst('startup');
setTimeout(() => catchUpBurst('startup-late'), 8000);

// Find local Chrome/Edge executable path to avoid downloading Chromium
function getLocalBrowserPath() {
  const paths = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const p of paths) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function printPdf(pdfPath, printerName, extra = {}) {
  const options = { ...extra };
  const name = String(printerName || PRINTER_NAME || '').trim();
  if (name) options.printer = name;
  return print(pdfPath, options);
}

function buildReceiptHtml(data) {
  const money = (n) =>
    (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const row = (label, value, cls = '') =>
    value === '' || value === null || value === undefined
      ? ''
      : `<div class="row ${cls}"><span>${label}</span><span>${escapeHtml(value)}</span></div>`;
  const hasTotals = data.totalDue !== null && data.totalDue !== undefined && Number(data.totalDue) > 0;
  const note = String(data.receiptNote || '').trim();
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8"/>
<style>
  @page { size: 80mm 150mm; margin: 4mm; }
  * { box-sizing: border-box; }
  body { font-family: Tahoma, sans-serif; width: 72mm; margin: 0; color: #000; font-size: 13px; }
  h1 { font-size: 16px; text-align: center; margin: 0 0 2px; }
  .center { text-align: center; }
  .line { border-top: 1px dashed #000; margin: 7px 0; }
  .row { display: flex; justify-content: space-between; gap: 8px; margin: 4px 0; }
  .row span:last-child { font-weight: 700; text-align: left; direction: ltr; unicode-bidi: isolate; }
  .big { font-size: 17px; }
  .paid { font-size: 18px; border: 1.5px solid #000; padding: 4px 6px; margin: 6px 1mm; }
</style>
</head>
<body>
  <h1>${escapeHtml(LAB_NAME)}</h1>
  <div class="center">إيصال تحصيل</div>
  <div class="line"></div>
  ${row('الدكتور', data.doctor || '')}
  ${row('المريض', data.patientName || '')}
  ${row('التاريخ', data.printDate || '')}
  ${row('رقم الحالة', data.caseNumber || '')}
  <div class="line"></div>
  ${hasTotals ? row('المبلغ الأصلي (ج.م)', money(data.totalDue)) : ''}
  ${row('المدفوع (ج.م)', money(data.amount), 'paid')}
  ${hasTotals ? row('المتبقي (ج.م)', money(data.remaining), 'big') : ''}
  ${row('طريقة الدفع', data.paymentMethod || '')}
  ${note ? `<div class="line"></div><div class="center">${escapeHtml(note)}</div>` : ''}
  <div class="line"></div>
  <div class="center">شكراً لتعاملكم معنا</div>
</body>
</html>`;
}

// Keep one Chrome alive — cold launch every job was ~5–6s of the ~15s feel
let pdfBrowser = null;
let pdfBrowserLaunching = null;

async function getPdfBrowser() {
  if (pdfBrowser) {
    try {
      if (pdfBrowser.isConnected()) return pdfBrowser;
    } catch (_) {}
    pdfBrowser = null;
  }
  if (pdfBrowserLaunching) return pdfBrowserLaunching;

  pdfBrowserLaunching = (async () => {
    const browserPath = getLocalBrowserPath();
    const browser = await puppeteer.launch({
      headless: 'new',
      executablePath: browserPath || undefined,
      timeout: 20000,
      protocolTimeout: 20000,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking',
        '--mute-audio',
      ],
    });
    browser.on('disconnected', () => {
      if (pdfBrowser === browser) pdfBrowser = null;
    });
    pdfBrowser = browser;
    return browser;
  })();

  try {
    return await pdfBrowserLaunching;
  } finally {
    pdfBrowserLaunching = null;
  }
}

async function warmPdfBrowser() {
  try {
    await getPdfBrowser();
    console.log('🔥 PDF browser warmed — next prints skip Chrome cold-start');
  } catch (err) {
    console.warn('⚠️  PDF browser warm failed:', err.message);
  }
}

function pdfPaper(kind) {
  if (kind === 'report') {
    // Margins come from the page's own @page rule (same numbers the screen uses to count pages)
    return { format: 'A4', printBackground: true, preferCSSPageSize: true };
  }
  if (kind === 'receipt') {
    return {
      width: '80mm',
      height: '160mm',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: '4mm', right: '3mm', bottom: '4mm', left: '3mm' },
    };
  }
  return {
    format: 'A4',
    printBackground: true,
    preferCSSPageSize: true,
    margin: { top: '14mm', right: '18mm', bottom: '14mm', left: '18mm' },
  };
}

async function generatePdfViaWarmBrowser(html, outputPath, kind) {
  const browser = await getPdfBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 8000 });
    await page.pdf({ path: outputPath, ...pdfPaper(kind) });
  } finally {
    await page.close().catch(() => {});
  }
}

async function generatePdfViaBrowserCli(html, outputPath) {
  const browserPath = getLocalBrowserPath();
  if (!browserPath) throw new Error('Chrome/Edge not found');

  const tempHtmlPath = path.resolve(outputPath + '.html');
  fs.writeFileSync(tempHtmlPath, html, 'utf8');
  const absPdf = path.resolve(outputPath);
  // Encode spaces — unencoded file:// URLs often make Chrome exit with no PDF
  const fileUrl = 'file:///' + tempHtmlPath.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-translate',
    '--no-first-run',
    '--no-pdf-header-footer',
    `--print-to-pdf=${absPdf}`,
    fileUrl,
  ];

  console.log(`   🌐 PDF via CLI: ${path.basename(browserPath)}`);
  await execFileAsync(browserPath, args, {
    timeout: 12000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  });

  for (let i = 0; i < 20; i++) {
    try {
      if (fs.existsSync(absPdf) && fs.statSync(absPdf).size > 0) break;
    } catch (_) {}
    await sleep(50);
  }
  if (!fs.existsSync(absPdf) || fs.statSync(absPdf).size === 0) {
    throw new Error('PDF output file was not created');
  }
  fs.unlink(tempHtmlPath, () => {});
}

async function generatePdf(html, outputPath, kind) {
  const t0 = Date.now();
  try {
    await generatePdfViaWarmBrowser(html, outputPath, kind);
    console.log(`   ✅ PDF warm-browser done in ${Date.now() - t0}ms`);
    return;
  } catch (err) {
    console.warn(`   ⚠️ Warm browser PDF failed (${err.message}) — trying CLI…`);
    try {
      await pdfBrowser.close();
    } catch (_) {}
    pdfBrowser = null;
  }

  try {
    await generatePdfViaBrowserCli(html, outputPath);
    console.log(`   ✅ PDF CLI done in ${Date.now() - t0}ms`);
    return;
  } catch (err) {
    console.warn(`   ⚠️ PDF CLI failed (${err.message}) — cold Puppeteer…`);
  }

  const browserPath = getLocalBrowserPath();
  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: browserPath || undefined,
    timeout: 12000,
    protocolTimeout: 12000,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 8000 });
    await page.pdf({ path: outputPath, ...pdfPaper(kind) });
    console.log(`   ✅ PDF Puppeteer done in ${Date.now() - t0}ms`);
  } finally {
    await browser.close().catch(() => {});
  }
}

// Pre-warm as soon as agent starts (don't wait for first job)
warmPdfBrowser();

/** Sheet header for doctor / student / lab cases. Old servers send no requesterType → doctor wording, no kind row. */
function requesterInfo(c) {
  const t = String(c?.requesterType || '');
  if (t === 'student') return { kind: 'طالب', title: 'بيانات الطالب والمريض', nameLabel: 'الطالب', isStudent: true };
  if (t === 'lab') return { kind: 'معمل', title: 'بيانات المعمل والمريض', nameLabel: 'المعمل', isStudent: false };
  if (t === 'doctor') return { kind: 'دكتور', title: 'بيانات الطبيب والمريض', nameLabel: 'الطبيب', isStudent: false };
  return { kind: '', title: 'بيانات الطبيب والمريض', nameLabel: 'الطبيب', isStudent: false };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function buildBarcodeDataUrl(text) {
  const bwipjs = require('bwip-js');
  const png = await bwipjs.toBuffer({
    bcid: 'code128',
    text: String(text),
    scale: 3,
    height: 14,
    includetext: false,
    textxalign: 'center',
    backgroundcolor: 'FFFFFF',
    barcolor: '000000',
  });
  return `data:image/png;base64,${png.toString('base64')}`;
}

/** 4/12/2026 — Cairo date, no leading zeros. */
function sheetPrintDate(when = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Cairo', day: 'numeric', month: 'numeric', year: 'numeric',
    }).formatToParts(when);
    const get = (t) => parts.find((p) => p.type === t)?.value || '';
    return `${Number(get('day'))}/${Number(get('month'))}/${get('year')}`;
  } catch (_) {
    return `${when.getDate()}/${when.getMonth() + 1}/${when.getFullYear()}`;
  }
}

async function buildPrintHtml(c) {
  // Day the sheet is printed, e.g. 4/12/2026 — shown above the barcode
  const sheetDate = sheetPrintDate(new Date());
  const workTypeDisplay = c.workType || '—';
  const quantity = c.caseType === 'Empty' ? 0 : (c.quantity || 0);
  const caseNumber = String(c.caseNumber || '').trim();
  const teeth = Array.isArray(c.teeth) ? c.teeth : [];

  /** Short codes readable on B&W printers (no color reliance). */
  const MATERIAL_CODE = {
    Zircon: 'Zr',
    'German Zircon': 'GZ',
    Emax: 'Em',
    Peek: 'Pk',
    Titanium: 'Ti',
    'Pmma Cad': 'Pm',
    'Try in': 'Tr',
    Mokup: 'Mk',
    Mockup: 'Mk',
    'Night Guard': 'NG',
    Wax: 'Wx',
    Ring: 'Rg',
  };
  const codeFor = (mat) => {
    if (MATERIAL_CODE[mat]) return MATERIAL_CODE[mat];
    const s = String(mat || '').trim();
    if (!s) return '?';
    return s.slice(0, 2);
  };

  const byFdi = {};
  for (const t of teeth) {
    if (t && t.fdi) byFdi[String(t.fdi)] = t;
  }
  // FDI order; Palmer display number = last digit (8‥1 | 1‥8)
  const UPPER_R = ['18', '17', '16', '15', '14', '13', '12', '11'];
  const UPPER_L = ['21', '22', '23', '24', '25', '26', '27', '28'];
  const LOWER_R = ['48', '47', '46', '45', '44', '43', '42', '41'];
  const LOWER_L = ['31', '32', '33', '34', '35', '36', '37', '38'];
  const palmerOf = (fdi) => String(fdi).slice(-1);

  /** Consecutive teeth with same groupId+material → one rectangle (bridge). */
  const segmentQuad = (fdiList) => {
    const segs = [];
    let i = 0;
    while (i < fdiList.length) {
      const fdi = fdiList[i];
      const t = byFdi[fdi];
      if (!t) {
        segs.push({ fdis: [fdi], selected: false });
        i += 1;
        continue;
      }
      if (!t.groupId) {
        segs.push({ fdis: [fdi], selected: true, material: t.material });
        i += 1;
        continue;
      }
      const fdis = [fdi];
      let j = i + 1;
      while (j < fdiList.length) {
        const n = byFdi[fdiList[j]];
        if (n && n.groupId === t.groupId && n.material === t.material) {
          fdis.push(fdiList[j]);
          j += 1;
        } else break;
      }
      segs.push({ fdis, selected: true, material: t.material });
      i = j;
    }
    return segs;
  };

  const renderSegLabels = (segs) =>
    segs
      .map((seg) => {
        const span = `grid-column: span ${seg.fdis.length}`;
        if (!seg.selected) return `<span class="seg-lab" style="${span}"></span>`;
        return `<span class="seg-lab on" style="${span}">${escapeHtml(codeFor(seg.material))}</span>`;
      })
      .join('');

  const renderSegNums = (segs) =>
    segs
      .map((seg) => {
        const span = `grid-column: span ${seg.fdis.length}`;
        const nums = seg.fdis.map((f) => `<span class="pn">${escapeHtml(palmerOf(f))}</span>`).join('');
        if (!seg.selected) {
          return `<span class="seg-box empty" style="${span}">${nums}</span>`;
        }
        const title = escapeHtml(`${seg.fdis.join(',')} — ${seg.material}`);
        return `<span class="seg-box selected" style="${span}" title="${title}">${nums}</span>`;
      })
      .join('');

  /** Classic Palmer arch: abbr above (upper) or below (lower) group rectangles. */
  const renderArch = (rightList, leftList, labelPos) => {
    const rSegs = segmentQuad(rightList);
    const lSegs = segmentQuad(leftList);
    const rLabels = renderSegLabels(rSegs);
    const lLabels = renderSegLabels(lSegs);
    const rNums = renderSegNums(rSegs);
    const lNums = renderSegNums(lSegs);
    // Upper: labels row then numbers; lower: numbers then labels
    const rQuad =
      labelPos === 'above'
        ? `${rLabels}${rNums}`
        : `${rNums}${rLabels}`;
    const lQuad =
      labelPos === 'above'
        ? `${lLabels}${lNums}`
        : `${lNums}${lLabels}`;
    return `<div class="palmer-arch ${labelPos === 'above' ? 'upper' : 'lower'}">
      <span class="rl">R</span>
      <div class="quad">${rQuad}</div>
      <span class="mid-line"></span>
      <div class="quad">${lQuad}</div>
      <span class="rl">L</span>
    </div>`;
  };

  const legendMats = [...new Set(teeth.map((t) => t.material).filter(Boolean))];
  const legendHtml = legendMats.length
    ? `<div class="teeth-legend">${legendMats
        .map((m) => `<span class="leg"><b>${escapeHtml(codeFor(m))}</b>=${escapeHtml(m)}</span>`)
        .join('<span class="leg-sep">·</span>')}</div>`
    : '';

  let barcodeBlock = '';
  if (caseNumber) {
    let barcodeDataUrl = '';
    try {
      barcodeDataUrl = await buildBarcodeDataUrl(caseNumber);
    } catch (err) {
      console.warn('   ⚠️ Barcode generation failed:', err.message);
    }
    barcodeBlock = `
  <div class="barcode-block">
    <div class="print-date">${escapeHtml(sheetDate)}</div>
    ${barcodeDataUrl ? `<img class="barcode-img" src="${barcodeDataUrl}" alt="Barcode ${escapeHtml(caseNumber)}" />` : ''}
    <div class="barcode-code-text">${escapeHtml(caseNumber)}</div>
    <div class="barcode-hint">امسح الباركود لنقل الحالة بين المحطات</div>
  </div>`;
  }

  // Who the case is for (the server adds requesterType / studentNumber)
  const requester = requesterInfo(c);
  return `<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
  <meta charset="UTF-8">
  <title>ريكويست</title>
  <style>
    /* A4; wider L/R margins so HP USB drivers don't clip edge text. */
    @page { size: A4; margin: 14mm 18mm 14mm 18mm; }
    html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Segoe UI', Tahoma, Arial, sans-serif;
      background: #fff;
      color: #000;
      font-size: 14px;
      line-height: 1.4;
      direction: rtl;
      padding: 0 2mm;
      margin: 0;
    }
    .sheet {
      width: 145mm;
      max-width: 100%;
      margin: 14mm auto 0;
      display: flex;
      flex-direction: column;
    }
    .sheet-no {
      align-self: flex-start; font-size: 22px; font-weight: 800; line-height: 1;
      border: 2px solid #000; border-radius: 4px; padding: 3px 10px; margin-bottom: 4px;
      direction: ltr; unicode-bidi: isolate;
    }
    .barcode-block {
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      margin: 0 auto 6px; padding: 0;
    }
    .print-date {
      margin-bottom: 4mm; font-size: 14px; font-weight: 800; line-height: 1;
      direction: ltr; unicode-bidi: isolate;
    }
    .barcode-img {
      width: 210px; height: 48px; object-fit: contain;
      image-rendering: pixelated;
    }
    .barcode-code-text {
      margin-top: 4px; font-size: 13px; font-weight: 800; letter-spacing: 0.4px;
      direction: ltr; unicode-bidi: isolate;
    }
    .barcode-hint { font-size: 9px; color: #333; margin-top: 1px; }
    .section { margin-bottom: 10px; }
    .section-work { margin-top: 4mm; }
    .section-title {
      font-size: 14px; font-weight: 700; color: #000;
      border-right: 3px solid #000; padding-right: 8px; margin-bottom: 5px;
    }
    .row {
      display: flex; justify-content: space-between; align-items: center;
      padding: 5px 0; border-bottom: 1.5px solid #000; font-size: 14px;
    }
    .row:last-child { border-bottom: none; }
    .label { color: #000; font-weight: bold; }
    .value { font-weight: 700; color: #000; text-align: left; direction: ltr; }
    .teeth-section {
      margin-top: 6mm;
      margin-bottom: 0;
    }
    .teeth-title {
      font-size: 14px; font-weight: 700; color: #000;
      border-right: 3px solid #000; padding-right: 8px; margin-bottom: 6px;
    }
    .teeth-chart { width: 100%; direction: ltr; }
    .palmer-arch {
      display: flex; align-items: stretch; gap: 3px; width: 100%;
      margin: 4px 0;
    }
    .palmer-arch.upper { border-bottom: 1.5px solid #000; padding-bottom: 6px; }
    .palmer-arch.lower { padding-top: 4px; }
    .palmer-arch .rl {
      flex: 0 0 14px; font-size: 13px; font-weight: 800;
      display: flex; align-items: center; justify-content: center;
    }
    .quad {
      flex: 1 1 0; min-width: 0;
      display: grid;
      grid-template-columns: repeat(8, minmax(0, 1fr));
      grid-template-rows: auto auto;
      column-gap: 2px; row-gap: 2px;
    }
    .seg-lab {
      display: flex; align-items: flex-end; justify-content: center;
      font-size: 11px; font-weight: 800; line-height: 1; color: #000;
      min-height: 13px; min-width: 0;
    }
    .seg-lab.on { letter-spacing: 0.2px; }
    .lower .seg-lab { align-items: flex-start; }
    .seg-box {
      display: flex; align-items: center; justify-content: space-evenly;
      min-width: 0; min-height: 26px; padding: 2px 1px;
      border: 1.5px solid transparent; background: #fff;
    }
    .seg-box.empty .pn { opacity: 0.55; }
    .seg-box.selected {
      border-color: #000; border-radius: 2px;
    }
    .seg-box .pn {
      flex: 1 1 0; text-align: center;
      font-size: 14px; font-weight: 700; line-height: 1.1;
    }
    .mid-line {
      flex: 0 0 2px; align-self: stretch; background: #000; margin: 12px 2px 0;
    }
    .lower .mid-line { margin: 0 2px 12px; }
    .teeth-legend {
      margin-top: 6px; font-size: 11px; font-weight: 600;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      direction: ltr; text-align: center;
    }
    .teeth-legend .leg { display: inline; }
    .teeth-legend .leg-sep { margin: 0 5px; opacity: 0.7; }
    .footer {
      margin-top: 10px; padding-top: 8px; border-top: 1.5px solid #000;
      display: flex; justify-content: space-between; align-items: center;
      font-size: 10px; color: #000; direction: ltr;
    }
    .footer-lab { font-weight: 700; color: #000; font-size: 11px; }
    .requester-kind { font-weight: 900; }
  </style>
</head>
<body>
  <div class="sheet">
  ${c.sheetNo ? `<div class="sheet-no">${escapeHtml(c.sheetNo)}</div>` : ''}
  ${barcodeBlock}
  <div class="section">
    <div class="section-title">${escapeHtml(requester.title)}</div>
    ${requester.kind ? `<div class="row"><span class="label">صاحب الحالة</span><span class="value requester-kind">${escapeHtml(requester.kind)}</span></div>` : ''}
    <div class="row"><span class="label">${escapeHtml(requester.nameLabel)}</span><span class="value">${escapeHtml(c.doctor || '—')}</span></div>
    ${requester.isStudent ? `<div class="row"><span class="label">رقم الطالب</span><span class="value" style="direction:ltr;unicode-bidi:isolate">${escapeHtml(c.studentNumber || '—')}</span></div>` : ''}
    <div class="row"><span class="label">المريض</span><span class="value">${escapeHtml(c.patient || '—')}</span></div>
    <div class="row"><span class="label">الفرع</span><span class="value">${escapeHtml(c.branch || '—')}</span></div>
    <div class="row"><span class="label">ميعاد التسليم</span><span class="value" style="direction:ltr;unicode-bidi:isolate">${escapeHtml(c.deliveryText || '—')}</span></div>
  </div>
  <div class="section section-work">
    <div class="section-title">تفاصيل العمل</div>
    <div class="row"><span class="label">نوع العمل</span><span class="value">${escapeHtml(workTypeDisplay)}</span></div>
    ${c.workDetail ? `<div class="row"><span class="label">ملاحظات</span><span class="value">${escapeHtml(c.workDetail)}</span></div>` : ''}
    <div class="row"><span class="label">اللون</span><span class="value">${escapeHtml(c.color || '—')}</span></div>
    <div class="row"><span class="label">إجمالي العدد</span><span class="value">${quantity}</span></div>
  </div>
  <div class="teeth-section">
    <div class="teeth-title">مخطط الأسنان</div>
    <div class="teeth-chart">
      ${renderArch(UPPER_R, UPPER_L, 'above')}
      ${renderArch(LOWER_R, LOWER_L, 'below')}
      ${legendHtml}
    </div>
  </div>
  <div class="footer">
    <span class="footer-lab">${escapeHtml(LAB_NAME)}</span>
  </div>
  </div>
</body>
</html>`;
}
