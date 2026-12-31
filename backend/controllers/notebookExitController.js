const DentalCase = require('../models/DentalCase');
const MonthArchive = require('../models/MonthArchive');
const { parseNotesMeta } = require('../services/casePricingService');
const { isExitedCase, isCompletedCase } = require('../services/caseWorkflowService');
const { cairoDayKey } = require('../utils/cairoTime');
const {
  MAX_ROWS,
  parseNotebookText,
  matchNotebookRows,
  exitInstantForDay,
} = require('../services/notebookExit');
const { performExit } = require('./caseController');

const FIELDS =
  'caseNumber sheetNo patientName referringDoctor caseType notes currentStage status createdAt stageTimestamps.exited';
const RECENT_EXIT_DAYS = 90;
const WHATSAPP_GAP_MS = 4000;

function toRow(doc) {
  const meta = parseNotesMeta(doc.notes || '');
  return {
    id: String(doc._id),
    caseNumber: doc.caseNumber || '',
    sheetNo: doc.sheetNo || '',
    patient: doc.patientName || '',
    doctor: String(doc.referringDoctor || meta.doctor || meta.doctorName || '').trim(),
    caseType: doc.caseType || '',
    quantity: Number(meta.quantity) || null,
    stage: doc.currentStage || '',
    completed: isCompletedCase(doc),
    exited: isExitedCase(doc),
    exitedDay: doc.stageTimestamps?.exited ? cairoDayKey(doc.stageTimestamps.exited) : '',
    createdDay: doc.createdAt ? cairoDayKey(doc.createdAt) : '',
  };
}

/** Read-only: pasted text → rows with the case each one most likely means. */
exports.preview = async (req, res) => {
  try {
    const text = String(req.body?.text || '');
    if (!text.trim() || text.length > 50000) {
      return res.status(400).json({ success: false, message: 'الصق نص صفحة الدفتر الأول' });
    }
    const parsed = parseNotebookText(text);
    if (!parsed.rows.length) {
      return res.status(400).json({
        success: false,
        message: 'مفيش حالات مقروءة في النص — لازم كل حالة في سطر: الدكتور | المريض | العدد | النوع | ملاحظة',
      });
    }
    const since = new Date(Date.now() - RECENT_EXIT_DAYS * 24 * 3600 * 1000);
    const [openDocs, exitedDocs] = await Promise.all([
      DentalCase.find({ currentStage: { $ne: 'exited' }, status: { $ne: 'exited' } }).select(FIELDS).lean(),
      DentalCase.find({ currentStage: 'exited', 'stageTimestamps.exited': { $gte: since } })
        .select(FIELDS)
        .lean(),
    ]);
    const open = openDocs.map(toRow);
    const exited = exitedDocs.map(toRow);
    const rows = matchNotebookRows(parsed.rows, [...open, ...exited], parsed.date);
    const exitedById = new Map(exited.map((c) => [c.id, c]));
    return res.json({
      success: true,
      date: parsed.date,
      truncated: parsed.truncated,
      skipped: parsed.skipped.slice(0, 20),
      rows: rows.map((r) => ({ ...r, exitedCase: exitedById.get(r.exitedCaseId) || null })),
      openCases: open,
    });
  } catch (error) {
    console.error('notebook preview failed:', error);
    return res.status(500).json({ success: false, message: 'فشلت مطابقة صفحة الدفتر' });
  }
};

/** WhatsApp messages go out one by one with a gap, never as a burst. */
async function notifyDoctorsSlowly(docs) {
  const { notifyDoctorCaseStatus } = require('../services/whatsappService');
  for (const doc of docs) {
    await notifyDoctorCaseStatus(doc, 'exited');
    await new Promise((resolve) => setTimeout(resolve, WHATSAPP_GAP_MS));
  }
}

/** Exit the reviewed cases with the notebook's date. Each case succeeds or fails on its own. */
exports.confirm = async (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length || items.length > MAX_ROWS) {
      return res.status(400).json({ success: false, message: 'اختار الحالات اللي هتخرج' });
    }
    const when = exitInstantForDay(req.body?.date);
    if (!when.ok) return res.status(400).json({ success: false, message: when.message });
    const [year, month] = String(req.body.date).split('-').map(Number);
    const closed = await MonthArchive.findOne({ year, month, closedAt: { $ne: null } }).select('_id').lean();
    if (closed) {
      return res.status(409).json({ success: false, message: `شهر ${month}/${year} مقفول — غيّر تاريخ الخروج` });
    }

    const results = [];
    const exitedDocs = [];
    const seen = new Set();
    for (const item of items) {
      const id = String(item?.caseId || '');
      if (!/^[a-f\d]{24}$/i.test(id) || seen.has(id)) continue;
      seen.add(id);
      const result = { caseId: id, caseNumber: '', ok: false, message: '' };
      results.push(result);
      try {
        const doc = await DentalCase.findById(id);
        if (!doc) {
          result.message = 'الحالة غير موجودة';
          continue;
        }
        result.caseNumber = doc.caseNumber;
        const out = await performExit(doc, req.user, {
          exitedAt: when.at,
          allowUnfinished: item.allowUnfinished === true,
          notify: false,
          auditNote: `دفتر الخروج ${req.body.date}`,
        });
        result.ok = out.ok;
        result.message = out.message || '';
        if (out.ok) exitedDocs.push(doc);
      } catch (error) {
        console.error('notebook exit failed:', id, error);
        result.message = 'فشل إخراج الحالة';
      }
    }
    if (req.body.notifyDoctors === true && exitedDocs.length) {
      notifyDoctorsSlowly(exitedDocs).catch((err) =>
        console.warn('[whatsapp] notebook exit notify failed:', err?.message || err)
      );
    }
    return res.json({ success: true, exited: exitedDocs.length, results });
  } catch (error) {
    console.error('notebook confirm failed:', error);
    return res.status(500).json({ success: false, message: 'فشل إخراج الحالات' });
  }
};
