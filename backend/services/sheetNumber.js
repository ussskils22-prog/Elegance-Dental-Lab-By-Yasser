/**
 * What the printed case sheet needs from the saved case:
 *  - sheet number "request of the month / month", e.g. the 3rd request of December → "3/12"
 *  - the delivery date promised to the doctor
 * The sheet number is fixed on the case the first time it is printed, so a reprint shows the same.
 */
const { cairoParts, cairoMonthRange } = require('../utils/cairoTime');
const { metaOf } = require('../utils/caseDeadlines');

/** "3/12" */
function formatSheetNo(seq, month) {
  return `${Number(seq)}/${Number(month)}`;
}

/** Delivery date (+ time) from the case form, e.g. "05/12/2026 2:00 PM". Empty when not set. */
function deliveryText(meta = {}) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(meta.deliveryDate || ''));
  if (!m) return '';
  let out = `${m[3]}/${m[2]}/${m[1]}`;
  const t = /^(\d{1,2}):(\d{2})/.exec(String(meta.deliveryTime || ''));
  if (t) {
    const h = Number(t[1]);
    out += ` ${h % 12 || 12}:${t[2]} ${h < 12 ? 'AM' : 'PM'}`;
  }
  return out;
}

/** Rank of the case among the cases received in its Cairo month (1-based). */
async function monthSequence(DentalCase, doc) {
  const created = new Date(doc.createdAt);
  const p = cairoParts(created);
  const { start } = cairoMonthRange(p.year, p.month);
  const before = await DentalCase.countDocuments({
    $or: [
      { createdAt: { $gte: start, $lt: created } },
      { createdAt: created, _id: { $lt: doc._id } },
    ],
  });
  return { seq: before + 1, month: p.month };
}

/** Cairo month of an instant: { key: '2026-12', month: 12, start: Date } */
function monthOf(now = new Date()) {
  const p = cairoParts(now);
  return { key: `${p.year}-${String(p.month).padStart(2, '0')}`, month: p.month, start: cairoMonthRange(p.year, p.month).start };
}

/**
 * Next number for a case being registered now. Atomic per month: seq = max(counter, cases already
 * in the month) + 1, so two cases saved at once never share a number and older cases keep theirs.
 */
async function nextSheetNo(Model, now = new Date()) {
  const m = monthOf(now);
  const already = await Model.countDocuments({ createdAt: { $gte: m.start, $lte: now } });
  const counters = Model.db.collection('sheetcounters');
  const res = await counters.findOneAndUpdate(
    { _id: m.key },
    [{ $set: { seq: { $add: [{ $max: [{ $ifNull: ['$seq', 0] }, already] }, 1] } } }],
    { upsert: true, returnDocument: 'after' }
  );
  const doc = res && res.value !== undefined ? res.value : res;
  return formatSheetNo(doc.seq, m.month);
}

/** One-off: give this month's cases that have no number yet their place in the month. */
async function numberThisMonth(Model, now = new Date()) {
  const m = monthOf(now);
  const rows = await Model.find({ createdAt: { $gte: m.start }, sheetNo: { $in: ['', null] } })
    .select('_id createdAt')
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  let n = 0;
  for (const row of rows) {
    const { seq, month } = await monthSequence(Model, row);
    const r = await Model.updateOne({ _id: row._id, sheetNo: { $in: ['', null] } }, { $set: { sheetNo: formatSheetNo(seq, month) } });
    n += r.modifiedCount || 0;
  }
  return n;
}

/** Kinds that show the month number: the case sheet and the sticker (button on the case card). */
const SHEET_NO_KINDS = ['sheet', 'sticker'];

/** Adds sheetNo, deliveryText, requesterType and studentNumber to print data when the case can be found. Never throws. */
async function enrichSheetData(printData) {
  const caseNumber = String(printData?.caseNumber || '').trim();
  if (!caseNumber || !SHEET_NO_KINDS.includes(String(printData?.jobKind || 'sheet'))) return printData;
  try {
    const DentalCase = require('../models/DentalCase');
    const doc = await DentalCase.findOne({ caseNumber })
      .select('_id createdAt notes sheetNo requesterType studentNumber')
      .lean();
    if (!doc) return printData;
    let sheetNo = String(doc.sheetNo || '');
    if (!sheetNo && doc.createdAt) {
      const { seq, month } = await monthSequence(DentalCase, doc);
      sheetNo = formatSheetNo(seq, month);
      await DentalCase.updateOne({ _id: doc._id, sheetNo: { $in: ['', null] } }, { $set: { sheetNo } });
    }
    const requesterType = ['doctor', 'student', 'lab'].includes(doc.requesterType) ? doc.requesterType : 'doctor';
    return {
      ...printData,
      sheetNo,
      deliveryText: deliveryText(metaOf(doc)),
      // The sheet shows who the case is for (doctor / student / lab) and the student's number
      requesterType,
      studentNumber: requesterType === 'student' ? String(doc.studentNumber || '') : '',
    };
  } catch (err) {
    console.warn('[sheet] could not add sheet number / delivery date:', err?.message || err);
    return printData;
  }
}

module.exports = { formatSheetNo, deliveryText, monthSequence, enrichSheetData, nextSheetNo, numberThisMonth, monthOf };
