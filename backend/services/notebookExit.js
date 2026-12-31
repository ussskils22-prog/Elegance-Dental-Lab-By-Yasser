/**
 * Exit notebook: reception writes the day's deliveries on paper. The page is
 * photographed, turned into text by Claude, and pasted here. This file turns that
 * text into rows and finds the case each row talks about.
 * Pure functions only: nothing here reads or writes the database.
 */
const { normalizeDoctorKey, levenshtein } = require('../utils/doctorName');
const { parsePartKind, splitNormalizedCaseTypeParts } = require('../utils/caseTypeParts');
const { cairoDayKey, cairoDateTimeToUtc } = require('../utils/cairoTime');

const MAX_ROWS = 100;
const NAME_OK = 0.8;
const NAME_MAYBE = 0.5;

function toLatinDigits(value) {
  return String(value ?? '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

/** Material family, so "ZR" on paper equals "Zircon" / "German Zircon" on the system. */
function materialFamily(value) {
  const s = String(value || '').toLowerCase();
  if (/try\s*in|tryin|tray\s*in/.test(s) && !/after\s+t/.test(s)) return 'tryin';
  if (/zircon|\bzr\b|زركون|زيركون/.test(s)) return 'zircon';
  if (/e\s*\.?\s*max|ايماكس|إيماكس/.test(s)) return 'emax';
  if (/pmma/.test(s)) return 'pmma';
  if (/peek/.test(s)) return 'peek';
  if (/titanium/.test(s)) return 'titanium';
  if (/guard/.test(s)) return 'nightguard';
  if (/mokup|mock\s*up/.test(s)) return 'mockup';
  if (/\bwax\b|واكس/.test(s)) return 'wax';
  if (/\bring\b/.test(s)) return 'ring';
  return '';
}

function kindFromText(value) {
  const s = String(value || '');
  if (/اعاد|إعاد|redo|remake/i.test(s)) return 'Redo';
  if (/تعديل|modif/i.test(s)) return 'Modification';
  return '';
}

/** "28/12", "28-12-2026" → "2026-12-28". Without a year: the latest such day that is not in the future. */
function parseNotebookDate(value, now = new Date()) {
  const s = toLatinDigits(value);
  const today = cairoDayKey(now);
  const iso = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  const dmy = iso ? null : /(\d{1,2})\s*[/\-.]\s*(\d{1,2})(?:\s*[/\-.]\s*(\d{4}|\d{2}))?/.exec(s);
  if (!iso && !dmy) return '';
  const day = Number(iso ? iso[3] : dmy[1]);
  const month = Number(iso ? iso[2] : dmy[2]);
  let year = Number(iso ? iso[1] : dmy[3] || 0);
  if (year && year < 100) year += 2000;
  const key = (y) => `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (!year) {
    year = Number(today.slice(0, 4));
    if (key(year) > today) year -= 1;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return '';
  return key(year);
}

/**
 * One case per line: doctor | patient | units | type | note.
 * Also accepts a copied table (tabs), a markdown table, and a leading row number.
 */
function parseNotebookText(text, now = new Date()) {
  let date = '';
  const rows = [];
  const skipped = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
    if (!line || /^```/.test(line)) continue;
    const separator = line.includes('|') ? '|' : line.includes('\t') ? '\t' : '';
    if (!separator) {
      const found = /تاريخ|date|^[\d٠-٩۰-۹\s/.\-*]+$/i.test(line) ? parseNotebookDate(line, now) : '';
      if (found && !date) date = found;
      else if (!found) skipped.push(line);
      continue;
    }
    let cells = line.replace(/^\|/, '').replace(/\|$/, '').split(separator);
    cells = cells.map((c) => c.replace(/\*\*/g, '').trim());
    if (cells.every((c) => /^:?-*:?$/.test(c))) continue; // |---|---|
    if (cells.some((c) => /^(المريض|اسم المريض|patient)$/i.test(c))) continue; // header
    // Leading row number: the units column would then sit fourth.
    if (/^\d+$/.test(toLatinDigits(cells[0])) && !/^\d+$/.test(toLatinDigits(cells[2] || ''))) cells.shift();
    const uncertain = cells.some((c) => /[؟?]/.test(c));
    cells = cells.map((c) => c.replace(/\(\s*[؟?]\s*\)|[؟?]/g, '').trim());
    const [doctor = '', patient = '', units = '', type = '', ...rest] = cells;
    if (!doctor && !patient) {
      skipped.push(line);
      continue;
    }
    const n = parseInt(toLatinDigits(units).replace(/[^\d]/g, ''), 10);
    rows.push({
      doctor,
      patient,
      units: Number.isFinite(n) && n > 0 ? n : null,
      type,
      note: rest.filter(Boolean).join(' '),
      uncertain,
    });
  }
  return { date, rows: rows.slice(0, MAX_ROWS), skipped, truncated: rows.length > MAX_ROWS };
}

const GENERIC_WORDS = new Set(['معمل', 'عياده', 'عيادات', 'مركز', 'دكتور', 'دكتوره']);

/** Name words without "lab"/"clinic" and without a leading "ال", which paper and system use freely. */
function nameWords(name) {
  const all = normalizeDoctorKey(name).split(' ').filter(Boolean);
  const own = all.filter((w) => !GENERIC_WORDS.has(w));
  return (own.length ? own : all).map((w) => (w.length > 4 ? w.replace(/^ال/, '') : w));
}

function wordSimilarity(a, b) {
  if (a === b) return 1;
  const longest = Math.max(a.length, b.length);
  return longest ? 1 - levenshtein(a, b) / longest : 0;
}

/**
 * 0..1. Paper names are often shorter than the system's ("سلطان" for "محمد سلطان"),
 * so each paper word is looked up in the case name; missing words cost only a little.
 */
function nameSimilarity(paper, system) {
  const a = nameWords(paper);
  const b = nameWords(system);
  if (!a.length || !b.length) return 0;
  const joined = wordSimilarity(a.join(''), b.join(''));
  const [small, big] = a.length <= b.length ? [a, b] : [b, a];
  const free = [...big];
  let sum = 0;
  for (const word of small) {
    let best = -1;
    let bestScore = 0;
    free.forEach((other, i) => {
      const s = wordSimilarity(word, other);
      if (s > bestScore) {
        bestScore = s;
        best = i;
      }
    });
    if (best >= 0) free.splice(best, 1);
    sum += bestScore;
  }
  const byWord = (sum / small.length) * (big.length > small.length ? 0.88 : 1);
  return Math.max(joined, byWord);
}

/** Per-part materials and units of a stored case. */
function describeCaseWork(caseType, quantity) {
  const parts = splitNormalizedCaseTypeParts(caseType).map((part) => {
    const { kind, bare } = parsePartKind(part);
    const m = /\((\d+)\)/.exec(bare);
    return { kind, family: materialFamily(bare), units: m ? Number(m[1]) : null };
  });
  const listed = parts.reduce((sum, p) => sum + (p.units || 0), 0);
  return { parts, units: listed || Number(quantity) || null };
}

function scoreCase(row, c) {
  const doctor = nameSimilarity(row.doctor, c.doctor);
  const patient = nameSimilarity(row.patient, c.patient);
  const work = describeCaseWork(c.caseType, c.quantity);
  const family = materialFamily(row.type);
  const sameFamily = work.parts.filter((p) => family && p.family === family);
  // null = unknown on one side, so it neither helps nor hurts
  const type = !family || !work.parts.some((p) => p.family) ? null : sameFamily.length > 0;
  const units =
    !row.units || !work.units
      ? null
      : work.units === row.units || sameFamily.some((p) => p.units === row.units);
  const wantKind = kindFromText(`${row.type} ${row.note}`);
  const kinds = work.parts.map((p) => p.kind);
  const kind = wantKind ? kinds.includes(wantKind) : !kinds.length || kinds.includes('New');
  const points = (v, w) => (v === null ? w / 2 : v ? w : 0);
  const score = doctor * 0.38 + patient * 0.38 + points(units, 0.1) + points(type, 0.1) + points(kind, 0.04);
  return { doctor, patient, units, type, kind, score };
}

/**
 * Statuses:
 *  match  – one clear case, safe to pre-select
 *  review – candidates exist but a person has to choose
 *  exited – the clear match has already left
 *  none   – nothing similar
 * cases: [{id, caseNumber, doctor, patient, caseType, quantity, exited, createdDay}]
 */
function matchNotebookRows(rows, cases, date = '') {
  const results = rows.map((row, index) => {
    const ranked = cases
      .map((c) => ({ c, m: scoreCase(row, c) }))
      .filter(({ m }) => m.patient >= NAME_MAYBE && m.doctor >= NAME_MAYBE)
      .sort((x, y) => y.m.score - x.m.score);
    const open = ranked.filter(({ c }) => !c.exited);
    const isStrong = ({ c, m }) =>
      m.doctor >= NAME_OK &&
      m.patient >= NAME_OK &&
      m.units !== false &&
      m.type !== false &&
      (m.units === true || m.type === true) &&
      !(date && c.createdDay && c.createdDay > date);
    const best = open[0];
    // An equally good case that already left means this row may be the one that left.
    const rival = ranked.find((r) => r !== best);
    let status = 'none';
    if (best) {
      const clear = !rival || best.m.score - rival.m.score >= 0.06;
      status = isStrong(best) && clear && !row.uncertain ? 'match' : 'review';
    }
    const gone = ranked.find((r) => r.c.exited && isStrong(r));
    if (gone && (!best || gone.m.score - best.m.score >= 0.06)) status = 'exited';
    return {
      index,
      ...row,
      status,
      caseId: status === 'match' ? best.c.id : null,
      exitedCaseId: status === 'exited' ? gone.c.id : null,
      candidates: open.slice(0, 5).map(({ c, m }) => ({ id: c.id, score: Math.round(m.score * 100) })),
    };
  });
  // Two paper lines pointing at one case: neither is certain.
  const used = new Map();
  for (const r of results) if (r.caseId) used.set(r.caseId, (used.get(r.caseId) || 0) + 1);
  for (const r of results) {
    if (r.caseId && used.get(r.caseId) > 1) {
      r.status = 'review';
      r.caseId = null;
    }
  }
  return results;
}

/** Exit instant for a notebook day: now for today, noon Cairo for an earlier day. */
function exitInstantForDay(day, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) || parseNotebookDate(day, now) !== day) {
    return { ok: false, message: 'تاريخ الخروج غير صحيح' };
  }
  const today = cairoDayKey(now);
  if (day > today) return { ok: false, message: 'تاريخ الخروج لا يمكن أن يكون في المستقبل' };
  const oldest = cairoDayKey(new Date(now.getTime() - 60 * 24 * 3600 * 1000));
  if (day < oldest) return { ok: false, message: 'تاريخ الخروج أقدم من 60 يوم — راجع التاريخ' };
  return { ok: true, at: day === today ? now : cairoDateTimeToUtc(day, '12:00') };
}

module.exports = {
  MAX_ROWS,
  parseNotebookDate,
  parseNotebookText,
  materialFamily,
  nameSimilarity,
  describeCaseWork,
  matchNotebookRows,
  exitInstantForDay,
};
