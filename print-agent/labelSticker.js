/**
 * USB label printer (e.g. Xprinter XP-Q371U): one sticker in two parts —
 *   top:    the sheet number of the month ("3/12")
 *   bottom: the case barcode (same Code 128 as the sheet and the card)
 *
 * The sticker is sent to the printer as raw TSPL commands (the printer's own language), not as a PDF:
 * the size is exact whatever page size the Windows driver has, and the barcode bars are sharp.
 * Best effort: a missing / busy label printer never blocks or fails the sheet.
 *
 * config.json:
 *   LABEL_PRINTER_NAME   Windows printer name (empty = off; the Bluetooth sticker is used instead)
 *   LABEL_WIDTH_MM       label width across the printer, default 50
 *   LABEL_HEIGHT_MM      label length, default 40
 *   LABEL_SHIFT_DOTS     move the whole print up (negative) / down, in dots (8 dots = 1 mm), default -144
 */

const DOTS_PER_MM = 8; // 203 dpi
// Tested on the lab's XP-Q371U with 50×40 mm labels (4 Dec 2026)
const DEFAULTS = { width: 50, height: 40, shift: -144 };

let cfg = { printer: '', ...DEFAULTS };
let lastResult = { ok: null, at: null, error: '' };

function clampNum(v, min, max, def) {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : def;
}

function init(config = {}) {
  cfg = {
    printer: String(config.LABEL_PRINTER_NAME || '').trim(),
    width: clampNum(config.LABEL_WIDTH_MM, 20, 110, DEFAULTS.width),
    height: clampNum(config.LABEL_HEIGHT_MM, 15, 120, DEFAULTS.height),
    shift: clampNum(config.LABEL_SHIFT_DOTS, -400, 400, DEFAULTS.shift),
  };
  return cfg;
}

function enabled() {
  return !!cfg.printer;
}

/** TSPL strings are in double quotes: keep printable ASCII only, no quotes. */
function tsplText(value) {
  return String(value ?? '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/"/g, '')
    .trim();
}

/** Code 128 width in modules (bars + spaces), measured with bwip-js. */
function code128Modules(text) {
  try {
    const bwipjs = require('bwip-js');
    const svg = bwipjs.toSVG({ bcid: 'code128', text, height: 5, scale: 1 });
    const m = svg.match(/viewBox="0 0 (\d+(?:\.\d+)?)/);
    if (m) return Math.ceil(Number(m[1]));
  } catch (_) {
    /* fall back to an estimate */
  }
  return 11 * (text.length + 3) + 2;
}

/** The sticker as TSPL commands: number on top, a line, the barcode, the case number under it. */
function buildLabelTspl({ sheetNo, caseNumber }, size = cfg) {
  const w = size.width * DOTS_PER_MM;
  const no = tsplText(sheetNo);
  const code = tsplText(caseNumber);
  const lines = [
    // Printable area is 8 mm longer than the label so the number can sit higher (shift) without
    // cutting the barcode — this is the layout that came out right on the real labels.
    `SIZE ${size.width} mm,${size.height + 8} mm`,
    'GAP 2 mm,0 mm',
    'DIRECTION 1',
    'REFERENCE 0,0',
    `SHIFT ${size.shift}`,
    'CLS',
  ];
  if (no) {
    // Font "5" is 32×48 dots; ×2 → 64 dots a character. Smaller if the number is long.
    const mul = no.length * 64 <= w - 16 ? 2 : 1;
    const x = Math.max(0, Math.round((w - no.length * 32 * mul) / 2));
    lines.push(`TEXT ${x},14,"5",0,${mul},${mul},"${no}"`);
  }
  lines.push(`BAR 16,202,${w - 32},3`);
  if (code) {
    const modules = code128Modules(code);
    const narrow = modules * 2 <= w - 8 ? 2 : 1; // wide bars when they fit
    const x = Math.max(0, Math.round((w - modules * narrow) / 2));
    lines.push(`BARCODE ${x},218,"128",120,0,0,${narrow},${narrow},"${code}"`);
    // Font "3" is 16×24 dots a character
    const tx = Math.max(0, Math.round((w - code.length * 16) / 2));
    lines.push(`TEXT ${tx},348,"3",0,1,1,"${code}"`);
  }
  lines.push('PRINT 1,1');
  return lines.join('\r\n') + '\r\n';
}

/** Send bytes to a Windows printer as RAW (no driver layout), through PowerShell + winspool. */
function sendRaw(printerName, filePath) {
  const path = require('path');
  const { execFile } = require('child_process');
  const script = path.join(__dirname, 'raw-print.ps1');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Printer', printerName, '-File', filePath],
      { windowsHide: true, timeout: 30000 },
      (err, stdout, stderr) => {
        const out = String(stdout || '').trim();
        if (err) return reject(new Error(String(stderr || '').trim() || err.message));
        if (!out.startsWith('OK')) return reject(new Error(out || 'raw print failed'));
        resolve(out);
      }
    );
  });
}

/**
 * Print one sticker. deps = { runSerializedPrint(task), sendRaw?(printer, file) }.
 * Resolves true/false, never throws.
 */
async function printLabel(data, deps = {}) {
  if (!enabled() || !String(data?.sheetNo || data?.caseNumber || '').trim()) return false;
  const path = require('path');
  const os = require('os');
  const fs = require('fs');
  const file = path.join(os.tmpdir(), `label_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.tspl`);
  const send = deps.sendRaw || sendRaw;
  const serial = deps.runSerializedPrint || ((task) => task());
  try {
    fs.writeFileSync(file, buildLabelTspl(data), 'ascii');
    await serial(() => send(cfg.printer, file));
    lastResult = { ok: true, at: new Date().toISOString(), error: '' };
    console.log(`   🏷️  Label printed on [${cfg.printer}]: ${data.sheetNo || ''} ${data.caseNumber || ''}`);
    return true;
  } catch (err) {
    lastResult = { ok: false, at: new Date().toISOString(), error: err.message };
    console.warn(`   🏷️  Label not printed (${data.sheetNo || data.caseNumber}): ${err.message}`);
    return false;
  } finally {
    fs.unlink(file, () => {});
  }
}

function labelStatus() {
  return { enabled: enabled(), printer: cfg.printer, size: `${cfg.width}x${cfg.height}`, ...lastResult };
}

module.exports = { init, enabled, buildLabelTspl, printLabel, labelStatus };
