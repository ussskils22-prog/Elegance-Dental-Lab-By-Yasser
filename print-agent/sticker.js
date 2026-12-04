/**
 * Small Bluetooth (BLE) sticker printer: after each case sheet, print a sticker with the
 * sheet number ("3/12") for the case box.
 *
 * Works with the common cheap thermal sticker printers that take ESC/POS over BLE
 * (service 18F0, write characteristic 2AF1) — e.g. the "P2_xxxx" printer of the Toprint app.
 * Best effort: a missing / busy sticker printer never blocks or fails the sheet.
 *
 * config.json (all optional):
 *   STICKER_ENABLED      true | false        (default true)
 *   STICKER_BLE_NAME     name prefix          (default "P2_")
 *   STICKER_BLE_ADDRESS  "86:67:7A:8D:30:FD" (wins over the name)
 *   STICKER_TOP_DOTS     space above the number, 8 dots = 1 mm (default 96)
 */

const SERVICE = '18f0';
const WRITE_CHAR = '2af1';
const SCAN_MS = 12000;

let noble = null;
let cfg = { enabled: true, name: 'P2_', address: '', topDots: 96 };
let chain = Promise.resolve();
let lastResult = { ok: null, at: null, error: '' };

function normAddr(a) {
  return String(a || '').replace(/[:-]/g, '').toLowerCase();
}

function init(config = {}) {
  cfg = {
    enabled: config.STICKER_ENABLED !== false,
    name: String(config.STICKER_BLE_NAME || 'P2_'),
    address: normAddr(config.STICKER_BLE_ADDRESS),
    topDots: Math.max(0, Math.min(255, Number(config.STICKER_TOP_DOTS) || 96)),
  };
  if (!cfg.enabled) return;
  try {
    noble = require('@stoprocent/noble');
  } catch (err) {
    noble = null;
    console.warn('🏷️  Sticker printer disabled — Bluetooth library missing:', err.message);
  }
}

/** ESC/POS bytes: number big, bold, centered, then feed to the next sticker. */
function stickerBytes(text, topDots = 96) {
  const t = Buffer.from(String(text || '').replace(/[^\x20-\x7e]/g, ''), 'ascii');
  return Buffer.concat([
    Buffer.from([0x1b, 0x40]), // reset
    Buffer.from([0x1b, 0x4a, topDots & 0xff]), // move down from the top edge
    Buffer.from([0x1b, 0x61, 0x01]), // center
    Buffer.from([0x1b, 0x45, 0x01]), // bold
    Buffer.from([0x1d, 0x21, 0x55]), // 6x width, 6x height
    t,
    Buffer.from([0x0a]),
    Buffer.from([0x1d, 0x21, 0x00, 0x1b, 0x45, 0x00]),
    Buffer.from([0x1d, 0x0c]), // feed to the start of the next sticker
  ]);
}

function waitPoweredOn(timeoutMs = 8000) {
  if (noble.state === 'poweredOn') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      noble.removeListener('stateChange', on);
      reject(new Error(`Bluetooth is ${noble.state || 'off'}`));
    }, timeoutMs);
    const on = (s) => {
      if (s === 'poweredOn') {
        clearTimeout(t);
        noble.removeListener('stateChange', on);
        resolve();
      }
    };
    noble.on('stateChange', on);
  });
}

function findPrinter() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(async () => {
      noble.removeListener('discover', onFound);
      try { await noble.stopScanningAsync(); } catch (_) {}
      reject(new Error('sticker printer not found (is it on and not connected to a phone?)'));
    }, SCAN_MS);
    const onFound = async (p) => {
      const name = String(p.advertisement?.localName || '');
      // Windows often hides the name in the scan, so the printer's ESC/POS service also counts
      const uuids = (p.advertisement?.serviceUuids || []).map((u) => String(u).toLowerCase());
      const hit = cfg.address
        ? normAddr(p.address || p.id) === cfg.address
        : (name && name.startsWith(cfg.name)) || uuids.some((u) => u === SERVICE || u.startsWith('000018f0'));
      if (!hit) return;
      clearTimeout(timer);
      noble.removeListener('discover', onFound);
      try { await noble.stopScanningAsync(); } catch (_) {}
      resolve(p);
    };
    noble.on('discover', onFound);
    noble.startScanningAsync([], false).catch((err) => {
      clearTimeout(timer);
      noble.removeListener('discover', onFound);
      reject(err);
    });
  });
}

async function sendOnce(text) {
  await waitPoweredOn();
  const p = await findPrinter();
  await p.connectAsync();
  try {
    const { characteristics } = await p.discoverSomeServicesAndCharacteristicsAsync([SERVICE], [WRITE_CHAR]);
    const ch = characteristics && characteristics[0];
    if (!ch) throw new Error('sticker printer has no ESC/POS write channel');
    const data = stickerBytes(text, cfg.topDots);
    for (let i = 0; i < data.length; i += 20) {
      await ch.writeAsync(data.subarray(i, i + 20), true);
      await new Promise((r) => setTimeout(r, 30));
    }
    await new Promise((r) => setTimeout(r, 800));
  } finally {
    try { await p.disconnectAsync(); } catch (_) {}
  }
}

/** Queue a sticker. Resolves true/false, never throws. */
function printSticker(text) {
  if (!cfg.enabled || !noble || !String(text || '').trim()) return Promise.resolve(false);
  const run = chain.then(async () => {
    try {
      await Promise.race([
        sendOnce(text),
        new Promise((_, rej) => setTimeout(() => rej(new Error('sticker timed out')), 30000)),
      ]);
      lastResult = { ok: true, at: new Date().toISOString(), error: '' };
      console.log(`   🏷️  Sticker printed: ${text}`);
      return true;
    } catch (err) {
      lastResult = { ok: false, at: new Date().toISOString(), error: err.message };
      console.warn(`   🏷️  Sticker not printed (${text}): ${err.message}`);
      return false;
    }
  });
  chain = run.catch(() => {});
  return run;
}

function stickerStatus() {
  return { enabled: cfg.enabled && !!noble, ...lastResult };
}

module.exports = { init, printSticker, stickerBytes, stickerStatus };
