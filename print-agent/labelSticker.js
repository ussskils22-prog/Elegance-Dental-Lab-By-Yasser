/**
 * USB label printer (e.g. Xprinter XP-Q371U): after each case sheet, one sticker in two parts —
 *   top:    the sheet number of the month ("3/12")
 *   bottom: the case barcode (same Code 128 as the sheet and the card)
 *
 * The sticker is a small PDF the size of the label, sent to the Windows printer like the sheets.
 * Best effort: a missing / busy label printer never blocks or fails the sheet.
 *
 * config.json:
 *   LABEL_PRINTER_NAME   Windows printer name (empty = off; the Bluetooth sticker is used instead)
 *   LABEL_WIDTH_MM       default 50
 *   LABEL_HEIGHT_MM      default 30
 */

let cfg = { printer: '', width: 50, height: 30 };
let lastResult = { ok: null, at: null, error: '' };

function clampMm(v, def) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 15 && n <= 120 ? n : def;
}

function init(config = {}) {
  cfg = {
    printer: String(config.LABEL_PRINTER_NAME || '').trim(),
    width: clampMm(config.LABEL_WIDTH_MM, 50),
    height: clampMm(config.LABEL_HEIGHT_MM, 30),
  };
  return cfg;
}

function enabled() {
  return !!cfg.printer;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Code 128 as SVG: vector bars stay sharp at any label size. */
function barcodeSvg(text) {
  const bwipjs = require('bwip-js');
  return bwipjs.toSVG({ bcid: 'code128', text: String(text), height: 10, includetext: false });
}

/** Label page: number on top, barcode under it. */
function buildLabelHtml({ sheetNo, caseNumber }, size = cfg) {
  const w = size.width;
  const h = size.height;
  const no = escapeHtml(String(sheetNo || '').trim());
  const code = String(caseNumber || '').trim();
  const svg = code ? barcodeSvg(code) : '';
  // Top half for the number, bottom half for the barcode + its digits
  const numberMm = Math.min(h * 0.36, (w * 0.8) / Math.max(2.2, no.length * 0.62));
  return `<!DOCTYPE html>
<html lang="ar"><head><meta charset="utf-8"/>
<style>
  @page { size: ${w}mm ${h}mm; margin: 0; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${w}mm; height: ${h}mm; overflow: hidden; background: #fff; color: #000; }
  body { display: flex; flex-direction: column; font-family: Arial, Tahoma, sans-serif; padding: 1.2mm 2mm; }
  .top { flex: 0 0 46%; display: flex; align-items: center; justify-content: center;
         border-bottom: 0.35mm solid #000; }
  .no { font-size: ${numberMm.toFixed(2)}mm; font-weight: 900; line-height: 1; direction: ltr; }
  .bottom { flex: 1 1 auto; display: flex; flex-direction: column; align-items: center; justify-content: center;
            padding-top: 0.8mm; min-height: 0; }
  .bars { width: 92%; height: ${(h * 0.3).toFixed(2)}mm; }
  .bars svg { width: 100%; height: 100%; display: block; }
  .code { font-size: ${Math.max(2, h * 0.085).toFixed(2)}mm; font-weight: 700; letter-spacing: 0.2mm;
          margin-top: 0.5mm; direction: ltr; }
</style></head>
<body>
  <div class="top"><div class="no">${no}</div></div>
  <div class="bottom">
    ${svg ? `<div class="bars">${svg.replace(/<svg /, '<svg preserveAspectRatio="none" ')}</div>` : ''}
    <div class="code">${escapeHtml(code)}</div>
  </div>
</body></html>`;
}

function pdfOptions(size = cfg) {
  return {
    width: `${size.width}mm`,
    height: `${size.height}mm`,
    printBackground: true,
    preferCSSPageSize: true,
    margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' },
  };
}

/**
 * Print one sticker. deps = { generatePdf(html, path, kind), printPdf(path, printer, options), runSerializedPrint(task) }.
 * Resolves true/false, never throws.
 */
async function printLabel(data, deps) {
  if (!enabled() || !String(data?.sheetNo || data?.caseNumber || '').trim()) return false;
  const path = require('path');
  const os = require('os');
  const fs = require('fs');
  const pdfPath = path.join(os.tmpdir(), `label_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.pdf`);
  try {
    await deps.generatePdf(buildLabelHtml(data), pdfPath, 'label');
    await deps.runSerializedPrint(() => deps.printPdf(pdfPath, cfg.printer, { scale: 'fit' }));
    lastResult = { ok: true, at: new Date().toISOString(), error: '' };
    console.log(`   🏷️  Label printed on [${cfg.printer}]: ${data.sheetNo || ''} ${data.caseNumber || ''}`);
    return true;
  } catch (err) {
    lastResult = { ok: false, at: new Date().toISOString(), error: err.message };
    console.warn(`   🏷️  Label not printed (${data.sheetNo || data.caseNumber}): ${err.message}`);
    return false;
  } finally {
    fs.unlink(pdfPath, () => {});
  }
}

function labelStatus() {
  return { enabled: enabled(), printer: cfg.printer, size: `${cfg.width}x${cfg.height}`, ...lastResult };
}

module.exports = { init, enabled, buildLabelHtml, pdfOptions, printLabel, labelStatus };
