const { cairoParts, cairoMonthRange } = require('../utils/cairoTime');
const DentalCase = require('../models/DentalCase');
const AuditLog = require('../models/AuditLog');
const Notification = require('../models/Notification');
const User = require('../models/User');
const DoctorPricing = require('../models/DoctorPricing');
const DoctorPayment = require('../models/DoctorPayment');
const { validationResult } = require('express-validator');
const { emitToAll } = require('../services/socketService');
const {
  normalizeDoctorKey: normalizeDoctorKeyStrict,
  doctorKeysMatch,
  isExcludedWorkCaseType: isExcludedWorkCaseTypeShared,
  isNonBillableCase,
  parseNotesMeta: parseNotesMetaShared,
  calculateCaseCost,
  calculateCaseCostBreakdown,
  loadActiveMaterials,
  materialsToDefaultPrices,
  findPricingForDoctor,
  mergePricesForDoctor,
  isExcludedWorkPart,
  splitNormalizedCaseTypeParts,
} = require('../services/casePricingService');
const {
  assertForwardTransition,
  assertStationTransition,
  assertCanComplete,
  assertCanExit,
  isExitedCase,
} = require('../services/caseWorkflowService');
const { parsePartKind } = require('../utils/caseTypeParts');
const { isClientPortalRole, requesterTypeForRole } = require('../utils/clientRoles');
const {
  normalizeStudentNumber,
  isValidStudentNumber,
  STUDENT_NUMBER_REQUIRED_MESSAGE,
} = require('../services/studentNumber');
const {
  ensureClientAccount,
  retagCasesForClientName,
  setRequesterTypeInNotes,
  persistRequesterType,
  applyRequesterTypeFromNotes,
} = require('../services/clientAccountEnsure');

const URGENT_PRIORITIES = ['urgent', 'high'];

function caseIsLab(doc) {
  if (!doc) return false;
  const overlaid = applyRequesterTypeFromNotes(doc);
  return String(overlaid.requesterType || '').toLowerCase() === 'lab';
}

function priorityForRequester(requesterType, priority) {
  if (String(requesterType || '').toLowerCase() === 'lab') return 'normal';
  return priority;
}

function presentCase(row) {
  const next = applyRequesterTypeFromNotes(row);
  const plain = next && typeof next.toObject === 'function' ? next.toObject() : { ...next };
  if (caseIsLab(plain) && URGENT_PRIORITIES.includes(String(plain.priority || '').toLowerCase())) {
    plain.priority = 'normal';
  }
  return plain;
}

let labUrgentSweep = null;
async function sweepUrgentLabCases() {
  if (labUrgentSweep) return labUrgentSweep;
  labUrgentSweep = (async () => {
    const rows = await DentalCase.find({ priority: { $in: URGENT_PRIORITIES } })
      .select('_id requesterType notes priority')
      .lean();
    const ids = rows.filter((row) => caseIsLab(row)).map((row) => row._id);
    if (ids.length) {
      await DentalCase.collection.updateMany({ _id: { $in: ids } }, { $set: { priority: 'normal' } });
    }
  })().catch((err) => {
    labUrgentSweep = null;
    throw err;
  });
  return labUrgentSweep;
}

const { checkDoctorName, listKnownDoctorNames } = require('../services/doctorDirectory');
const { arabicLooseRegex } = require('../utils/searchRegex');
const { canAddClient, mustPickFromList, notInListMessage, findClientAccount } = require('../services/clientDirectoryPolicy');
const { normalizeDoctorKey: sameNameKey } = require('../utils/doctorName');
const { generateOperationsReport } = require('../services/operationsReport');
const { findSimilarDoctorNames } = require('../utils/doctorName');

// Doctor-name typo check is advisory: screens call GET /cases/doctor-name-check and ask
// "did you mean …?" before saving. The server does not block saves, because similar names
// (سامي/سامح, منة/منى) are often different real doctors and intake must never stall.

async function maybeEnsureClientAccount(req, name, requesterType) {
  if (!name || isClientPortalRole(req.user?.role)) return null;
  // Doctors and labs are added by the admin only; reception may still auto-add students.
  if (!canAddClient(req.user?.role, requesterType)) return null;
  try {
    return await ensureClientAccount(name, requesterType, { retag: false });
  } catch (err) {
    console.error('[ensureClientAccount]', name, err?.message || err);
    return null;
  }
}

/** Validate create payload for quantity / empty / work type rigor */
function validateCreateCaseBusinessRules({ caseType, notes }) {
  const ct = String(caseType || '').trim();
  if (!ct) {
    return 'نوع العمل مطلوب';
  }

  const meta = parseNotesMeta(notes || '');
  const lower = ct.toLowerCase();
  const isEmpty =
    lower.includes('empty') ||
    ct.includes('غير معروف') ||
    lower === 'empty';

  if (isEmpty) {
    return null;
  }

  if (isNonBillableCase(ct, meta)) {
    // Redo / modification: allow create without positive qty
    return null;
  }

  const qty = Number(meta.quantity ?? meta.qty ?? 0);
  const hasParenQty = /\(\d+\)/.test(ct);
  if (!hasParenQty && (!Number.isFinite(qty) || qty < 1)) {
    return 'الكمية يجب أن تكون 1 على الأقل (إلا في حالات الفاضي / الإعادة / التعديل)';
  }

  return null;
}

function normalizeDocId(ref) {
  if (ref === undefined || ref === null) return '';
  if (typeof ref === 'object' && ref._id !== undefined) return String(ref._id);
  return String(ref);
}

function emitCaseUpdated(dentalCase, reqUser) {
  emitToAll('case:updated', {
    caseId: String(dentalCase._id),
    caseNumber: dentalCase.caseNumber,
    currentStage: dentalCase.currentStage,
    status: dentalCase.status,
    updatedBy: reqUser?.id,
    timestamp: new Date(),
  });
}

const parseNotesMeta = (notes) => {
  if (!notes || typeof notes !== 'string') return {};
  const normalized = notes.replace(/^\uFEFF/, '');
  // Accept __META__\n and __META__\r\n
  if (!normalized.startsWith('__META__')) return {};
  const rest = normalized.slice('__META__'.length).replace(/^\r?\n/, '');
  try {
    return JSON.parse(rest);
  } catch {
    return {};
  }
};

const sanitizeCaseImagePath = (rawUrl) => {
  const clean = String(rawUrl || '').trim();
  if (!clean || clean.startsWith('data:') || clean.startsWith('blob:')) return '';
  if (/^https?:\/\//i.test(clean)) {
    try {
      return new URL(clean).pathname || '';
    } catch {
      return '';
    }
  }
  return clean.startsWith('/') ? clean : `/${clean}`;
};

const sanitizeNotesMetaString = (notes) => {
  const prefix = '__META__\n';
  if (!notes || typeof notes !== 'string') return notes || '';
  const normalized = notes.replace(/^\uFEFF/, '');
  if (!normalized.startsWith('__META__')) return notes || '';
  const rest = normalized.slice('__META__'.length).replace(/^\r?\n/, '');
  try {
    const meta = JSON.parse(rest);
    const rawImages = Array.isArray(meta?.designImages) ? meta.designImages : [];
    const cleanedImages = [...new Set(rawImages.map(sanitizeCaseImagePath).filter(Boolean))];
    meta.designImages = cleanedImages;
    return `${prefix}${JSON.stringify(meta)}`;
  } catch {
    return notes;
  }
};

function isValidOriginalEntry(entry) {
  return !!(entry && typeof entry === 'object' && String(entry.workType || '').trim());
}

function quantityFromWorkType(workType) {
  const nums = [...String(workType || '').matchAll(/\((\d+)\)/g)].map((m) => parseInt(m[1], 10));
  return nums.length ? nums.reduce((a, b) => a + b, 0) : 0;
}

function workTypesEqual(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

function buildOriginalEntry(caseType, meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const quantity = Number(m.quantity);
  return {
    workType: String(caseType || m.workType || '').trim(),
    quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : quantityFromWorkType(caseType),
    color: String(m.color || '').trim(),
    workDetail: String(m.workDetail || '').trim(),
  };
}

function normalizeOriginalEntry(entry) {
  if (!isValidOriginalEntry(entry)) return null;
  const quantity = Number(entry.quantity);
  return {
    workType: String(entry.workType || '').trim(),
    quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : quantityFromWorkType(entry.workType),
    color: String(entry.color || '').trim(),
    workDetail: String(entry.workDetail || '').trim(),
  };
}

function originalFromCreatedAudit(audit, meta) {
  const caseType = String(audit?.details?.newValue?.caseType || '').trim();
  if (!caseType) return null;
  return normalizeOriginalEntry(buildOriginalEntry(caseType, meta));
}

/**
 * Dedicated field wins when it is not just a copy of the current (edited) work.
 * Create-audit recovers a late stamp that saved the edited work as "original".
 */
function resolveOriginalEntry(stored, meta, currentCaseType, audit) {
  const field = normalizeOriginalEntry(stored);
  const stamped = field || normalizeOriginalEntry(meta?.originalEntry);
  const fromAudit = originalFromCreatedAudit(audit, meta);
  const fromCurrent = normalizeOriginalEntry(buildOriginalEntry(currentCaseType, meta));

  if (field && !workTypesEqual(field.workType, currentCaseType)) {
    return field;
  }
  if (fromAudit && !workTypesEqual(fromAudit.workType, currentCaseType)) {
    return fromAudit;
  }
  return stamped || fromAudit || fromCurrent;
}

function applyOriginalEntryToNotes(notes, entry) {
  if (!entry || !notes || typeof notes !== 'string') return notes;
  if (!String(notes).replace(/^\uFEFF/, '').startsWith('__META__')) return notes;
  const meta = parseNotesMeta(notes);
  meta.originalEntry = entry;
  return sanitizeNotesMetaString(`__META__\n${JSON.stringify(meta)}`);
}

function applyOriginalToDoc(dentalCase, entry) {
  const locked = normalizeOriginalEntry(entry);
  if (!dentalCase || !locked) return null;
  dentalCase.originalEntry = locked;
  if (typeof dentalCase.markModified === 'function') {
    dentalCase.markModified('originalEntry');
  }
  dentalCase.notes = applyOriginalEntryToNotes(dentalCase.notes, locked);
  return locked;
}

function shouldPersistOriginal(row, chosen) {
  if (!chosen) return false;
  const existing = normalizeOriginalEntry(row?.originalEntry);
  if (!existing) return true;
  if (workTypesEqual(existing.workType, chosen.workType)) return false;
  return workTypesEqual(existing.workType, row?.caseType);
}

function persistOriginalEntries(ops) {
  if (!ops.length) return;
  DentalCase.collection.bulkWrite(ops, { ordered: false }).catch((err) => {
    console.warn('[originalEntry] backfill failed', err?.message || err);
  });
}

/** Freeze first intake on the document field. Never overwrite a real original. */
function stampOriginalEntry(notes, caseType, fallbackMeta, fallbackCaseType) {
  if (!notes || typeof notes !== 'string') return notes;
  if (!String(notes).replace(/^\uFEFF/, '').startsWith('__META__')) return notes;
  const meta = parseNotesMeta(notes || '');
  const sourceMeta =
    fallbackMeta && typeof fallbackMeta === 'object' && Object.keys(fallbackMeta).length
      ? fallbackMeta
      : meta;
  const locked =
    normalizeOriginalEntry(sourceMeta.originalEntry) ||
    normalizeOriginalEntry(meta.originalEntry) ||
    normalizeOriginalEntry(buildOriginalEntry(fallbackCaseType || caseType, sourceMeta));
  if (!locked) return notes;
  meta.originalEntry = locked;
  return sanitizeNotesMetaString(`__META__\n${JSON.stringify(meta)}`);
}

async function loadCreatedAudits(ids) {
  const list = (Array.isArray(ids) ? ids : []).filter(Boolean);
  if (!list.length) return new Map();
  const rows = await AuditLog.find({ caseId: { $in: list }, action: 'created' })
    .select('caseId details')
    .lean();
  const map = new Map();
  for (const row of rows) map.set(String(row.caseId), row);
  return map;
}

function presentCaseWithOriginal(row, audit) {
  const plain = presentCase(row);
  const meta = parseNotesMeta(plain.notes || '');
  const chosen = resolveOriginalEntry(plain.originalEntry, meta, plain.caseType, audit);
  if (chosen) {
    plain.originalEntry = chosen;
    plain.notes = applyOriginalEntryToNotes(plain.notes, chosen);
  }
  return plain;
}

async function stampOriginalEntryFromHistory(dentalCase, fallbackMeta, fallbackCaseType) {
  if (!dentalCase) return;
  const existing = normalizeOriginalEntry(dentalCase.originalEntry);
  if (existing && !workTypesEqual(existing.workType, dentalCase.caseType)) {
    applyOriginalToDoc(dentalCase, existing);
    return;
  }
  const audit = await AuditLog.findOne({ caseId: dentalCase._id, action: 'created' })
    .select('details')
    .lean();
  const meta = {
    ...parseNotesMeta(dentalCase.notes || ''),
    ...(fallbackMeta && typeof fallbackMeta === 'object' ? fallbackMeta : {}),
  };
  const chosen = resolveOriginalEntry(existing, meta, dentalCase.caseType, audit);
  if (
    chosen &&
    workTypesEqual(chosen.workType, dentalCase.caseType) &&
    fallbackCaseType &&
    !workTypesEqual(fallbackCaseType, dentalCase.caseType)
  ) {
    applyOriginalToDoc(dentalCase, buildOriginalEntry(fallbackCaseType, fallbackMeta || meta));
    return;
  }
  applyOriginalToDoc(dentalCase, chosen);
}

/** Force referring-doctor name inside __META__ notes (doctor portal cannot spoof). */
function forceDoctorNameInNotes(notes, doctorFullName) {
  const prefix = '__META__\n';
  const name = String(doctorFullName || '').trim();
  let meta = {};
  if (notes && typeof notes === 'string' && notes.startsWith(prefix)) {
    try {
      meta = JSON.parse(notes.slice(prefix.length)) || {};
    } catch {
      meta = {};
    }
  }
  meta.doctor = name;
  meta.requesterType = 'doctor';
  return `${prefix}${JSON.stringify(meta)}`;
}

function normalizeDoctorKey(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Portal ownership: account id first, exact name only for rows not linked yet. */
function portalDoctorClause(doctorFullName, doctorId) {
  const name = String(doctorFullName || '').trim();
  const exactName = new RegExp(`^${escapeRegex(name)}$`, 'i');
  const notesDoctor = new RegExp(`"doctor"\\s*:\\s*"${escapeRegex(name)}"`, 'i');
  const unlinked = {
    $or: [{ referringDoctorId: null }, { referringDoctorId: { $exists: false } }],
  };
  const clauses = [];
  if (doctorId) clauses.push({ referringDoctorId: doctorId });
  if (name) {
    clauses.push({ $and: [unlinked, { referringDoctor: exactName }] });
    clauses.push({
      $and: [
        unlinked,
        {
          $or: [
            { referringDoctor: { $exists: false } },
            { referringDoctor: null },
            { referringDoctor: '' },
          ],
        },
        { notes: notesDoctor },
      ],
    });
  }
  return clauses.length ? { $or: clauses } : null;
}

function pushAnd(filter, clause) {
  if (!clause) return;
  if (!filter.$and) filter.$and = [];
  filter.$and.push(clause);
}

function referringDoctorFromNotes(notes) {
  const meta = parseNotesMeta(notes || '');
  return String(meta.doctor || meta.doctorName || '')
    .trim()
    .replace(/\s+/g, ' ');
}

function looseDoctorName(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/^(د\.|د|dr\.|dr|doctor)\s*/i, '')
    .trim();
}

function caseBelongsToDoctor(doc, doctorFullName) {
  const want = looseDoctorName(doctorFullName);
  if (!want) return false;
  const fromField = looseDoctorName(doc.referringDoctor);
  if (fromField && fromField === want) return true;
  const meta = parseNotesMeta(doc.notes || '');
  const got = looseDoctorName(meta.doctor || meta.doctorName || '');
  return got === want;
}

// Create a new case
exports.createCase = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    let {
      patientName,
      patientEmail,
      patientPhone,
      requesterType,
      salaryAmount,
      notes,
      caseType,
      priority,
      dueDate,
    } =
      req.body;

    // Client portal accounts: lock referring name + requester type to the logged-in user
    if (isClientPortalRole(req.user?.role)) {
      notes = forceDoctorNameInNotes(notes, req.user.fullName);
      requesterType = requesterTypeForRole(req.user.role);
    }

    const businessError = validateCreateCaseBusinessRules({ caseType, notes });
    if (businessError) {
      return res.status(400).json({ success: false, message: businessError });
    }

    const normalizedRequesterType =
      requesterType === 'student' ? 'student' : requesterType === 'lab' ? 'lab' : 'doctor';
    // Reception registering a student case must write the student's number.
    const studentNumber =
      normalizedRequesterType === 'student' ? normalizeStudentNumber(req.body?.studentNumber) : '';
    if (
      normalizedRequesterType === 'student' &&
      !isClientPortalRole(req.user?.role) &&
      !isValidStudentNumber(studentNumber)
    ) {
      return res.status(400).json({
        success: false,
        code: 'STUDENT_NUMBER_REQUIRED',
        message: STUDENT_NUMBER_REQUIRED_MESSAGE,
      });
    }
    priority = priorityForRequester(normalizedRequesterType, priority);
    const createMeta = parseNotesMeta(notes || '');
    const notesFinal = stampOriginalEntry(notes ?? '', caseType, createMeta, caseType);
    const originalEntry =
      normalizeOriginalEntry(req.body?.originalEntry) ||
      normalizeOriginalEntry(parseNotesMeta(notesFinal).originalEntry) ||
      normalizeOriginalEntry(buildOriginalEntry(caseType, createMeta));
    const referringDoctor = referringDoctorFromNotes(notesFinal);
    let listAccount = null;
    if (referringDoctor && mustPickFromList(req.user?.role, normalizedRequesterType)) {
      listAccount = await findClientAccount(referringDoctor, normalizedRequesterType);
      if (!listAccount) {
        return res.status(422).json({
          success: false,
          code: 'CLIENT_NOT_IN_LIST',
          message: notInListMessage(normalizedRequesterType, referringDoctor),
        });
      }
    }
    const accountEnsure = listAccount ? { user: listAccount, action: 'existing' } : await maybeEnsureClientAccount(
      req,
      referringDoctor,
      normalizedRequesterType
    );
    const referringDoctorId = isClientPortalRole(req.user?.role)
      ? req.user.id
      : accountEnsure?.user?._id || null;

    const newCase = new DentalCase({
      patientName,
      patientEmail,
      patientPhone,
      requesterType: normalizedRequesterType,
      studentNumber,
      salaryAmount: Number.isFinite(Number(salaryAmount)) ? Number(salaryAmount) : 0,
      paymentStatus: 'unpaid',
      paidAt: null,
      paidBy: null,
      notes: notesFinal,
      referringDoctor,
      referringDoctorId,
      originalEntry,
      caseType,
      priority,
      dueDate: new Date(dueDate),
      createdBy: req.user.id,
      currentStage: 'waiting',
      status: 'waiting',
    });

    let lastSaveError;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) {
        newCase.caseNumber = undefined;
      }
      try {
        await newCase.save();
        lastSaveError = undefined;
        break;
      } catch (err) {
        lastSaveError = err;
        if (err?.code !== 11000) throw err;
      }
    }
    if (lastSaveError) throw lastSaveError;
    await newCase.populate('createdBy', 'fullName email role');

    // Create audit log (avoid storing full Mongoose doc in Mixed — circular refs / size)
    await AuditLog.create({
      caseId: newCase._id,
      caseNumber: newCase.caseNumber,
      action: 'created',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
      details: {
        newValue: {
          caseNumber: newCase.caseNumber,
          patientName: newCase.patientName,
          caseType: newCase.caseType,
        },
      },
    });

    // Create notification
    await Notification.create({
      type: 'case_created',
      title: 'حالة جديدة',
      message: `الحالة ${newCase.caseNumber} للمريض ${patientName}`,
      caseId: newCase._id,
      caseNumber: newCase.caseNumber,
      relatedUser: req.user.id,
      targetAudience: ['all'],
    });

    emitToAll('case:created', {
      caseId: String(newCase._id),
      caseNumber: newCase.caseNumber,
      patientName: newCase.patientName,
      createdBy: req.user.id,
      timestamp: new Date(),
    });

    res.status(201).json({
      success: true,
      message: 'Case created successfully',
      case: newCase,
      accountEnsure: accountEnsure
        ? {
            action: accountEnsure.action,
            email: accountEnsure.user?.email,
          }
        : undefined,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to create case',
      error: error.message,
    });
  }
};

// Secretary/admin: convert a name to doctor/student/lab, move/create the account, retag all cases
exports.retagRequesterByName = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const fullName = String(req.body?.fullName || '').trim();
    const requesterType =
      req.body?.requesterType === 'student'
        ? 'student'
        : req.body?.requesterType === 'lab'
          ? 'lab'
          : 'doctor';
    const caseIds = Array.isArray(req.body?.caseIds)
      ? req.body.caseIds.map((id) => String(id || '').trim()).filter(Boolean)
      : [];
    if (!fullName) {
      return res.status(400).json({ message: 'الاسم مطلوب' });
    }
    if (!canAddClient(req.user?.role, requesterType) && !(await findClientAccount(fullName, requesterType))) {
      return res.status(403).json({ success: false, message: 'تحويل الاسم لدكتور أو معمل جديد من صلاحية الأدمن بس' });
    }

    let account = { action: 'skipped', updatedCases: 0 };
    try {
      account = await ensureClientAccount(fullName, requesterType);
    } catch (err) {
      console.error('[retagRequesterByName] account', err?.message || err);
    }
    const updatedCases = await retagCasesForClientName(
      fullName,
      requesterType,
      caseIds,
      account?.user?._id || null
    );
    const n = Math.max(Number(account?.updatedCases || 0), Number(updatedCases || 0));

    res.status(200).json({
      success: true,
      message:
        requesterType === 'student'
          ? 'تم تحويل الاسم إلى طالب'
          : requesterType === 'lab'
            ? 'تم تحويل الاسم إلى معمل'
            : 'تم تحويل الاسم إلى دكتور',
      action: account?.action,
      updatedCases: n,
      user: account?.user
        ? {
            id: account.user._id,
            fullName: account.user.fullName,
            email: account.user.email,
            role: account.user.role,
          }
        : undefined,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to convert requester',
      error: error.message,
    });
  }
};

// Get all cases with pagination and filtering
exports.getAllCases = async (req, res) => {
  try {
    await sweepUrgentLabCases().catch(() => {});
    const { page = 1, limit = 10, stage, status, priority, search, scope, year, month } = req.query;

    const filter = {};

    if (stage) {
      filter.currentStage = stage;
    } else if (scope === 'open') {
      filter.currentStage = { $ne: 'exited' };
      filter.status = { $ne: 'exited' };
    } else if (scope === 'board') {
      const now = new Date();
      const yy = parseInt(year, 10);
      const mm = parseInt(month, 10);
      const y = Number.isFinite(yy) ? yy : cairoParts(now).year;
      const m = Number.isFinite(mm) && mm >= 1 && mm <= 12 ? mm : cairoParts(now).month;
      const { start, endExclusive: end } = cairoMonthRange(y, m);
      pushAnd(filter, {
        $or: [
          { currentStage: { $ne: 'exited' } },
          { 'stageTimestamps.exited': { $gte: start, $lt: end } },
        ],
      });
    }
    if (status) filter.status = status;
    if (priority) filter.priority = priority;

    const searchRe = arabicLooseRegex(search);
    if (searchRe) {
      pushAnd(filter, {
        $or: [
          { patientName: searchRe },
          { caseNumber: searchRe },
          { patientEmail: searchRe },
          { patientPhone: searchRe },
          { referringDoctor: searchRe },
        ],
      });
    }

    // Resolve doctor identity when JWT is present (optional auth on GET /)
    let doctorFullName = '';
    let doctorId = null;
    let isClientPortal = isClientPortalRole(req.user?.role);
    if (req.user?.userId || req.user?.id) {
      const uid = req.user.id || req.user.userId;
      if (!req.user.fullName || !req.user.role) {
        const u = await User.findById(uid).select('fullName role');
        if (u) {
          req.user.fullName = u.fullName;
          req.user.role = u.role;
          isClientPortal = isClientPortalRole(u.role);
        }
      }
      if (isClientPortal) {
        doctorFullName = String(req.user.fullName || '').trim();
        doctorId = uid;
      }
    }

    if (isClientPortal && (doctorId || doctorFullName)) {
      pushAnd(filter, portalDoctorClause(doctorFullName, doctorId));
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const requested = parseInt(limit, 10) || 10;
    const limitNum = Math.min(Math.max(1, requested), 2000);
    const skip = (pageNum - 1) * limitNum;
    const caseSelect =
      'caseNumber patientName patientEmail patientPhone requesterType notes referringDoctor referringDoctorId plyScanPath plyFileName currentStage status assignedTo createdBy caseType originalEntry priority dueDate salaryAmount paymentStatus paidAt stageTimestamps sheetNo studentNumber createdAt updatedAt';

    const listQuery = (q) =>
      q
        .populate('assignedTo', 'fullName email role')
        .populate('createdBy', 'fullName email role')
        .select(caseSelect);

    let cases;
    let total;
    if (scope === 'board' && Array.isArray(filter.$and)) {
      const openQ = { $and: [...filter.$and, { currentStage: { $ne: 'exited' } }] };
      const exitedQ = { $and: [...filter.$and, { currentStage: 'exited' }] };
      const [openCases, exitedCases, openTotal, exitedTotal] = await Promise.all([
        listQuery(DentalCase.find(openQ)).sort({ createdAt: -1 }).limit(2000).lean(),
        listQuery(DentalCase.find(exitedQ)).sort({ createdAt: -1 }).limit(1500).lean(),
        DentalCase.countDocuments(openQ),
        DentalCase.countDocuments(exitedQ),
      ]);
      const seen = new Set();
      cases = [];
      for (const row of [...openCases, ...exitedCases]) {
        const id = String(row._id);
        if (seen.has(id)) continue;
        seen.add(id);
        cases.push(row);
      }
      total = openTotal + exitedTotal;
    } else {
      [cases, total] = await Promise.all([
        listQuery(DentalCase.find(filter)).sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
        DentalCase.countDocuments(filter),
      ]);
    }

    const data = cases.map((row) => presentCaseWithOriginal(row, null));
    res.status(200).json({
      success: true,
      data,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        pages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch cases',
      error: error.message,
    });
  }
};

function isExcludedWorkCaseType(caseType) {
  return isExcludedWorkCaseTypeShared(caseType);
}

function isJundiDoctorName(name) {
  const doctor = String(name || '').toLowerCase();
  return doctor.includes('الجندي') || doctor.includes('jundi') || doctor.includes('gundi');
}

/** Normalize try-in phase labels so counters stay correct:
 *  - "try in before emax" → tryIn (not emax)
 *  - "emax after try in" → emax
 */
function normalizeMaterialPartForStats(part) {
  let lower = String(part || '').toLowerCase();
  if (/try\s*in\s+before|tray\s*in\s+before/.test(lower)) {
    return 'try in';
  }
  lower = lower
    .replace(/\s+after\s+try\s*in/gi, '')
    .replace(/\s+after\s+tray\s*in/gi, '')
    .replace(/\s+after\s+tary\s*in/gi, '')
    .trim();
  return lower;
}

function addMaterialUnits(stats, caseType, quantity, targets) {
  const parts = splitNormalizedCaseTypeParts(caseType);
  const overallQty = Number(quantity) > 0 ? Number(quantity) : 1;
  const jundiMap = {
    emax: 'jundiEmax',
    regularZircon: 'jundiRegularZircon',
    germanZircon: 'jundiGermanZircon',
    titanium: 'jundiTitanium',
    peek: 'jundiPeek',
  };

  for (const part of parts) {
    if (isExcludedWorkPart(part)) continue;
    const lower = normalizeMaterialPartForStats(part);
    const match = part.match(/\((\d+)\)/);
    const qty = match ? parseInt(match[1], 10) : overallQty;

    let key = '';
    if (lower.includes('emax')) key = 'emax';
    else if (lower.includes('german zircon') || lower.includes('german')) key = 'germanZircon';
    else if (lower.includes('zircon')) key = 'regularZircon';
    else if (lower.includes('titanium')) key = 'titanium';
    else if (lower.includes('peek')) key = 'peek';
    else if (lower.includes('pmma cad') || lower.includes('pmma')) key = 'pmma';
    else if (lower.includes('night guard') || lower.includes('nightguard')) key = 'nightGuard';
    else if (lower.includes('mokup') || lower.includes('mockup') || lower.includes('mock up') || lower.includes('موكب'))
      key = 'mokup';
    else if (lower.includes('try in') || lower.includes('tryin')) key = 'tryIn';
    else if (lower.includes('wax')) key = 'wax';
    else if (lower.includes('ring')) key = 'ring';
    else continue;

    if (targets.global) {
      stats[key] = (stats[key] || 0) + qty;
    }
    if (targets.jundi && jundiMap[key]) {
      const jk = jundiMap[key];
      stats[jk] = (stats[jk] || 0) + qty;
    }
  }
}

/** Live material counters for admin dashboard — always from DB exited cases */
exports.getExitedMaterialStats = async (req, res) => {
  try {
    const year = req.query.year ? Number(req.query.year) : null;
    const month = req.query.month ? Number(req.query.month) : null;
    const hasYear = Number.isFinite(year);
    const hasMonth = Number.isFinite(month) && month >= 1 && month <= 12;

    const cases = await DentalCase.find({ currentStage: 'exited' })
      .select('caseType notes referringDoctor stageTimestamps updatedAt createdAt')
      .lean();

    const inPeriod = (doc) => {
      if (!hasYear && !hasMonth) return true;
      const raw = doc?.stageTimestamps?.exited || doc?.updatedAt || doc?.createdAt;
      if (!raw) return false;
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return false;
      if (hasYear && cairoParts(d).year !== year) return false;
      if (hasMonth && cairoParts(d).month !== month) return false;
      return true;
    };

    const scoped = cases.filter(inPeriod);

    const stats = {
      emax: 0,
      regularZircon: 0,
      germanZircon: 0,
      titanium: 0,
      peek: 0,
      pmma: 0,
      nightGuard: 0,
      mokup: 0,
      tryIn: 0,
      wax: 0,
      ring: 0,
      jundiEmax: 0,
      jundiRegularZircon: 0,
      jundiGermanZircon: 0,
      jundiTitanium: 0,
      jundiPeek: 0,
    };

    const kindStats = { New: 0, Redo: 0, Modification: 0 };

    for (const doc of scoped) {
      const meta = parseNotesMeta(doc.notes || '');
      if (isNonBillableCase(doc.caseType, meta)) continue;

      const quantity = Number(meta.quantity ?? 1) || 1;
      const doctorName = String(meta.doctor || meta.doctorName || doc.referringDoctor || '').trim();
      const jundi = isJundiDoctorName(doctorName);

      addMaterialUnits(stats, doc.caseType, quantity, { global: true, jundi });

      for (const part of splitNormalizedCaseTypeParts(doc.caseType)) {
        if (isExcludedWorkPart(part)) continue;
        const { kind, bare } = parsePartKind(part);
        const match = bare.match(/\((\d+)\)/);
        const qty = match ? parseInt(match[1], 10) : quantity;
        if (kind === 'Redo') kindStats.Redo += qty;
        else if (kind === 'Modification') kindStats.Modification += qty;
        else kindStats.New += qty;
      }
    }

    const zircon = stats.regularZircon + stats.germanZircon + stats.titanium + stats.peek;
    const jundiZircon =
      stats.jundiRegularZircon + stats.jundiGermanZircon + stats.jundiTitanium + stats.jundiPeek;

    res.status(200).json({
      success: true,
      data: {
        ...stats,
        zircon,
        jundiZircon,
        kindStats,
        totalExitedCases: scoped.length,
        year: hasYear ? year : null,
        month: hasMonth ? month : null,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to compute material stats',
      error: error.message,
    });
  }
};

/** Active cases past / near delivery due date (admin + secretary). */
exports.getDeliveryAlerts = async (req, res) => {
  try {
    // One rule for "late" shared with the operations report (utils/caseDeadlines.js):
    // ready (completed) cases waiting for pickup are not late.
    const report = await generateOperationsReport();
    res.status(200).json({
      success: true,
      data: {
        overdue: report.overdue,
        dueSoon: report.dueSoon,
        stuck: report.stuck,
        readyWaiting: report.readyWaiting,
        overdueCount: report.counts.overdue,
        dueSoonCount: report.counts.dueSoon,
        stuckCount: report.counts.stuck,
        readyWaitingCount: report.counts.readyWaiting,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to compute delivery alerts',
      error: error.message,
    });
  }
};

/** GET /cases/operations-report — late, due soon, stuck, and ready-for-pickup cases. */
exports.getOperationsReport = async (req, res) => {
  try {
    // Printed report = last 7 days by default (all open cases ran to dozens of pages). ?period=all for everything.
    const weekly = String(req.query.period || 'week') !== 'all';
    res.status(200).json({ success: true, data: await generateOperationsReport(new Date(), { weekly }) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'تعذّر تجهيز تقرير التشغيل' });
  }
};

// Financial report rows + summary (admin only)
exports.getFinancialReport = async (req, res) => {
  try {
    const { year, month, doctor, paymentStatus } = req.query;

    const filter = { currentStage: 'exited' };
    if (paymentStatus && ['paid', 'unpaid'].includes(String(paymentStatus))) {
      filter.paymentStatus = String(paymentStatus);
    }

    const cases = await DentalCase.find(filter)
      .populate('assignedTo', 'fullName')
      .populate('createdBy', 'fullName role')
      .sort({ 'stageTimestamps.exited': -1, createdAt: -1 });

    const pricings = await DoctorPricing.find().lean();
    const materials = await loadActiveMaterials();
    const labDefaults = materialsToDefaultPrices(materials);
    const { frozenBillAmount, hasFrozenSnapshot } = require('../services/doctorBalanceService');

    const rows = cases
      .map((doc) => {
        const notesMeta = parseNotesMeta(doc.notes || '');
        if (isNonBillableCase(doc.caseType, notesMeta)) return null;

        const doctorNameRaw =
          notesMeta.doctor ||
          notesMeta.doctorName ||
          doc.referringDoctor ||
          (doc.assignedTo && doc.assignedTo.fullName) ||
          'غير محدد';
        const doctorName = String(doctorNameRaw).trim() || 'غير محدد';

        const createdAt = doc.createdAt ? new Date(doc.createdAt) : new Date();
        const exitedAt = doc.stageTimestamps?.exited
          ? new Date(doc.stageTimestamps.exited)
          : doc.updatedAt
            ? new Date(doc.updatedAt)
            : null;
        const doctorPrices = mergePricesForDoctor(pricings, doctorName);
        const livePricedAmount = calculateCaseCost(
          doc.caseType,
          notesMeta,
          doctorPrices,
          materials,
          labDefaults
        );
        const storedSalary = Number(doc.salaryAmount || 0);
        const frozen = frozenBillAmount(doc);
        const salaryAmount = hasFrozenSnapshot(doc)
          ? frozen
          : livePricedAmount > 0
            ? livePricedAmount
            : storedSalary;
        const payment = String(doc.paymentStatus || 'unpaid');

        return {
          id: String(doc._id),
          caseNumber: String(doc.caseNumber || ''),
          patientName: String(doc.patientName || ''),
          caseType: String(doc.caseType || 'General'),
          doctorName,
          assignedTo: doc.assignedTo ? String(doc.assignedTo.fullName || '') : null,
          currentStage: String(doc.currentStage || ''),
          salaryAmount,
          billedAmount: salaryAmount,
          pricedAmount: livePricedAmount,
          storedSalaryAmount: Number.isFinite(storedSalary) ? storedSalary : 0,
          revenueAmount: Number(doc.revenueAmount) || 0,
          paymentStatus: payment === 'paid' ? 'paid' : 'unpaid',
          paidAt: doc.paidAt || null,
          receivedAt: createdAt,
          receivedDateDisplay: createdAt.toISOString(),
          dueDate: doc.dueDate || null,
          notes: doc.notes || '',
          exitedAt,
        };
      })
      .filter(Boolean)
      .filter((row) => {
        const rowDate = row.exitedAt ? new Date(row.exitedAt) : new Date(row.receivedAt);
        if (year && Number(year) !== cairoParts(rowDate).year) return false;
        if (month && Number(month) !== cairoParts(rowDate).month) return false;
        if (doctor && !row.doctorName.toLowerCase().includes(String(doctor).toLowerCase().trim()))
          return false;
        return true;
      });

    const summary = rows.reduce(
      (acc, row) => {
        acc.totalCases += 1;
        acc.totalAmount += row.salaryAmount;
        if (row.paymentStatus === 'paid') {
          acc.paidCases += 1;
          acc.paidAmount += row.salaryAmount;
        }
        return acc;
      },
      { totalCases: 0, paidCases: 0, totalAmount: 0, paidAmount: 0 }
    );

    res.status(200).json({
      success: true,
      data: rows,
      summary: {
        ...summary,
        unpaidAmount: summary.totalAmount - summary.paidAmount,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch financial report',
      error: error.message,
    });
  }
};

/**
 * Read-only account summary for a doctor portal (exited billable cases + pricing).
 * Doctor: always self (req.user.fullName). Admin: ?doctor= (same name as ?as=).
 * Optional ?year=&month= filter by case exit date (stageTimestamps.exited).
 */
exports.getDoctorAccountSummary = async (req, res) => {
  try {
    const role = req.user?.role;
    let doctorName = '';

    let doctorId = null;
    if (isClientPortalRole(role)) {
      doctorName = String(req.user.fullName || '').trim();
      doctorId = req.user.id || req.user.userId;
    } else if (role === 'admin') {
      doctorName = String(req.query.doctor || '').trim();
      if (!doctorName) {
        return res.status(400).json({
          success: false,
          message: 'Query parameter doctor is required for admin',
        });
      }
    } else {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    if (!doctorName) {
      return res.status(400).json({ success: false, message: 'Doctor name is required' });
    }

    const year = req.query.year ? Number(req.query.year) : null;
    const month = req.query.month ? Number(req.query.month) : null;

    const [cases, pricings, payments] = await Promise.all([
      DentalCase.find({
        currentStage: 'exited',
        ...portalDoctorClause(doctorName, doctorId),
      })
        .select(
          'caseNumber patientName caseType notes referringDoctor referringDoctorId salaryAmount revenueAmount billSnapshot paymentStatus paidAt createdAt updatedAt stageTimestamps plyScanPath plyFileName'
        )
        .sort({ createdAt: -1 })
        .lean(),
      DoctorPricing.find().lean(),
      DoctorPayment.find().lean(),
    ]);

    const prices = mergePricesForDoctor(pricings, doctorName);
    const materials = await loadActiveMaterials();
    const labDefaults = materialsToDefaultPrices(materials);
    const { caseBillAmount, caseBillLines, resolveDoctorPaid } = require('../services/doctorBalanceService');

    const billableCases = [];
    let totalDue = 0;
    let paidFromCases = 0;

    for (const doc of cases) {
      const meta = parseNotesMetaShared(doc.notes || '');
      const linked =
        doctorId && doc.referringDoctorId && String(doc.referringDoctorId) === String(doctorId);
      if (!linked && !caseBelongsToDoctor(doc, doctorName)) continue;

      if (isNonBillableCase(doc.caseType, meta)) continue;

      const caseDoctor = String(
        doc.referringDoctor || meta.doctor || meta.doctorName || ''
      ).trim();

      const exitedAt = doc.stageTimestamps?.exited
        ? new Date(doc.stageTimestamps.exited)
        : doc.updatedAt
          ? new Date(doc.updatedAt)
          : doc.createdAt
            ? new Date(doc.createdAt)
            : new Date();
      if (year && Number.isFinite(year) && cairoParts(exitedAt).year !== year) continue;
      if (month && Number.isFinite(month) && cairoParts(exitedAt).month !== month) continue;

      // Prefer case-doctor merged prices (same as financial report), fall back to query doctor.
      const casePrices = mergePricesForDoctor(pricings, caseDoctor) || prices;
      const breakdown = calculateCaseCostBreakdown(
        doc.caseType,
        meta,
        casePrices,
        materials,
        labDefaults
      );
      const paymentStatus = String(doc.paymentStatus || 'unpaid') === 'paid' ? 'paid' : 'unpaid';
      const amount = caseBillAmount(doc, breakdown.total);
      const { lines, unitPrice } = caseBillLines(doc, breakdown);
      const salaryAmount = Number(doc.salaryAmount || 0);
      if (paymentStatus === 'paid') {
        paidFromCases += amount;
      }

      totalDue += amount;
      billableCases.push({
        id: String(doc._id),
        caseNumber: String(doc.caseNumber || ''),
        patientName: String(doc.patientName || ''),
        caseType: String(doc.caseType || ''),
        amount,
        quantity: breakdown.quantity,
        unitPrice,
        lines,
        paymentStatus,
        salaryAmount: Number.isFinite(salaryAmount) ? salaryAmount : 0,
        billedAmount: amount,
        plyScanPath: doc.plyScanPath || meta.plyScanPath || null,
        plyFileName: doc.plyFileName || meta.plyFileName || null,
        plyScanUrl: (() => {
          const path = doc.plyScanPath || meta.plyScanPath || meta.plyScanUrl || null;
          if (!path) return null;
          if (String(path).startsWith('http')) return String(path);
          return String(path).startsWith('/') ? String(path) : `/uploads/${String(path).replace(/^\/+/, '')}`;
        })(),
        receivedAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
        exitedAt: exitedAt.toISOString(),
      });
    }

    const doctorLedger = payments.filter((p) => doctorKeysMatch(p.doctorName, doctorName));
    const inPeriod = (p) => {
      if (!year && !month) return true;
      const d = p.paymentDate ? new Date(p.paymentDate) : null;
      if (!d) return false;
      if (year && Number.isFinite(year) && cairoParts(d).year !== year) return false;
      if (month && Number.isFinite(month) && cairoParts(d).month !== month) return false;
      return true;
    };
    const isChargeEntry = (p) => {
      const type = String(p?.entryType || '').toLowerCase().trim();
      if (type === 'charge') return true;
      const notes = String(p?.notes || '');
      return notes.startsWith('[CHARGE]') || notes.startsWith('[زيادة]');
    };
    const paidFromPayments = doctorLedger
      .filter((p) => !isChargeEntry(p))
      .filter((p) => !p.caseId)
      .filter(inPeriod)
      .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const chargesTotal = doctorLedger
      .filter((p) => isChargeEntry(p))
      .filter(inPeriod)
      .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    totalDue += chargesTotal;

    const balance = resolveDoctorPaid({ totalDue, paidFromCases, paidFromPayments });

    const ledger = doctorLedger
      .filter(inPeriod)
      .map((p) => ({
        id: String(p._id),
        amount: Number(p.amount) || 0,
        entryType: isChargeEntry(p) ? 'charge' : 'payment',
        paymentDate: p.paymentDate || null,
        notes: String(p.notes || ''),
        caseId: p.caseId ? String(p.caseId) : null,
        linkedToCase: !!p.caseId,
      }))
      .sort((a, b) => {
        const da = a.paymentDate ? new Date(a.paymentDate).getTime() : 0;
        const db = b.paymentDate ? new Date(b.paymentDate).getTime() : 0;
        return db - da;
      });

    res.status(200).json({
      success: true,
      data: {
        doctorName,
        doctorKey: normalizeDoctorKeyStrict(doctorName),
        totalDue: balance.totalDue,
        totalPaid: balance.totalPaid,
        remaining: balance.remaining,
        paidFromCases: balance.paidFromCases,
        paidFromPayments: balance.paidFromPayments,
        paidSource: balance.paidSource,
        caseCount: billableCases.length,
        cases: billableCases,
        ledger,
        filters: {
          year: year && Number.isFinite(year) ? year : null,
          month: month && Number.isFinite(month) ? month : null,
        },
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch doctor account summary',
      error: error.message,
    });
  }
};

const DOCTOR_MATERIAL_CATALOG = [
  { key: 'emax', label: 'Emax' },
  { key: 'regularZircon', label: 'Zircon' },
  { key: 'germanZircon', label: 'German Zircon' },
  { key: 'titanium', label: 'Titanium' },
  { key: 'peek', label: 'Peek' },
  { key: 'pmma', label: 'Pmma Cad' },
  { key: 'nightGuard', label: 'Night Guard' },
  { key: 'mokup', label: 'Mockup' },
  { key: 'tryIn', label: 'Try in' },
  { key: 'wax', label: 'Wax' },
  { key: 'ring', label: 'Ring' },
];

/**
 * Live material exit counts for a doctor (exited cases only).
 * Doctor: always self. Admin: ?doctor= (same name as portal ?as=).
 * Excludes redo / modification / empty via shared pricing helpers.
 * Counts derive from live cases so deletes auto-subtract.
 */
exports.getDoctorExitedMaterials = async (req, res) => {
  try {
    const role = req.user?.role;
    let doctorName = '';
    let doctorId = null;

    if (isClientPortalRole(role)) {
      doctorName = String(req.user.fullName || '').trim();
      doctorId = req.user.id || req.user.userId;
    } else if (role === 'admin') {
      doctorName = String(req.query.doctor || '').trim();
      if (!doctorName) {
        return res.status(400).json({
          success: false,
          message: 'يلزم تحديد اسم الدكتور (doctor) عند العرض من الأدمن',
        });
      }
    } else {
      return res.status(403).json({ success: false, message: 'غير مصرح بالوصول' });
    }

    if (!doctorName) {
      return res.status(400).json({ success: false, message: 'اسم الدكتور مطلوب' });
    }

    const cases = await DentalCase.find({
      currentStage: 'exited',
      ...portalDoctorClause(doctorName, doctorId),
    })
      .select('caseType notes referringDoctor referringDoctorId')
      .lean();

    const stats = {
      emax: 0,
      regularZircon: 0,
      germanZircon: 0,
      titanium: 0,
      peek: 0,
      pmma: 0,
      nightGuard: 0,
      mokup: 0,
      tryIn: 0,
      wax: 0,
      ring: 0,
    };

    let caseCount = 0;

    for (const doc of cases) {
      const meta = parseNotesMetaShared(doc.notes || '');
      const linked =
        doctorId && doc.referringDoctorId && String(doc.referringDoctorId) === String(doctorId);
      if (!linked && !caseBelongsToDoctor(doc, doctorName)) continue;

      if (isNonBillableCase(doc.caseType, meta)) continue;

      const quantity = Number(meta.quantity ?? 1) || 1;
      addMaterialUnits(stats, doc.caseType, quantity, { global: true, jundi: false });
      caseCount += 1;
    }

    const materials = DOCTOR_MATERIAL_CATALOG.map((item) => ({
      key: item.key,
      label: item.label,
      count: Number(stats[item.key] || 0),
    }));

    const totalUnits = materials.reduce((sum, row) => sum + row.count, 0);

    res.status(200).json({
      success: true,
      data: {
        doctorName,
        doctorKey: normalizeDoctorKeyStrict(doctorName),
        totalUnits,
        caseCount,
        materials,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'تعذر تحميل عدد الماتريال الخارجة',
      error: error.message,
    });
  }
};

// Get case by ID
exports.getCaseById = async (req, res) => {
  try {
    const dentalCase = await DentalCase.findById(req.params.id)
      .populate('assignedTo', 'fullName email role phone')
      .populate('createdBy', 'fullName email role');

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    if (isClientPortalRole(req.user?.role)) {
      const linked =
        dentalCase.referringDoctorId &&
        String(dentalCase.referringDoctorId) === String(req.user.id);
      if (!linked && !caseBelongsToDoctor(dentalCase, req.user.fullName)) {
        return res.status(403).json({ success: false, message: 'يمكنك عرض حالاتك فقط' });
      }
    }

    dentalCase.notes = sanitizeNotesMetaString(dentalCase.notes);
    const createdAudit = await AuditLog.findOne({ caseId: dentalCase._id, action: 'created' })
      .select('details')
      .lean();
    const presented = presentCaseWithOriginal(dentalCase, createdAudit);
    res.status(200).json({
      success: true,
      case: presented,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch case',
      error: error.message,
    });
  }
};

// Claim case (Atomic operation)
exports.claimCase = async (req, res) => {
  try {
    const existing = await DentalCase.findById(req.params.id).select(
      'assignedTo currentStage status caseNumber'
    );

    if (!existing) {
      return res.status(404).json({ message: 'Case not found' });
    }

    if (isExitedCase(existing)) {
      return res.status(400).json({
        success: false,
        message: 'لا يمكن استلام حالة خارجة',
      });
    }

    const dentalCase = await DentalCase.findOneAndUpdate(
      {
        _id: existing._id,
        currentStage: { $ne: 'exited' },
        status: { $ne: 'exited' },
        $or: [
          { assignedTo: null },
          { assignedTo: { $exists: false } },
          { assignedTo: req.user.id },
        ],
      },
      {
        $set: {
          assignedTo: req.user.id,
          assignedAt: new Date(),
          status: 'in_progress',
        },
      },
      { new: true }
    );

    if (!dentalCase) {
      return res.status(400).json({
        message: 'Case is already assigned to another user',
        assignedTo: existing.assignedTo,
      });
    }

    await dentalCase.populate('assignedTo', 'fullName email role');

    // Create audit log
    await AuditLog.create({
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      action: 'assigned',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
      details: { newValue: req.user.id },
    });

    // Create notification
    await Notification.create({
      type: 'case_assigned',
      title: 'Case Assigned',
      message: `Case ${dentalCase.caseNumber} has been claimed by ${req.user.fullName}`,
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      relatedUser: req.user.id,
      targetAudience: ['all'],
    });

    emitToAll('case:assigned', {
      caseId: String(dentalCase._id),
      caseNumber: dentalCase.caseNumber,
      assignedTo: req.user.id,
      assignedToName: req.user.fullName,
      timestamp: new Date(),
    });

    res.status(200).json({
      success: true,
      message: 'Case claimed successfully',
      case: dentalCase,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to claim case',
      error: error.message,
    });
  }
};

// Admin assign case
exports.assignCase = async (req, res) => {
  try {
    const { userId } = req.body;

    const dentalCase = await DentalCase.findById(req.params.id);

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const oldAssignee = dentalCase.assignedTo;

    dentalCase.assignedTo = userId;
    dentalCase.assignedAt = new Date();
    dentalCase.status = 'in_progress';

    await dentalCase.save();
    await dentalCase.populate('assignedTo', 'fullName email role');

    // Create audit log
    await AuditLog.create({
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      action: oldAssignee ? 'reassigned' : 'assigned',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
      details: { oldValue: oldAssignee, newValue: userId },
    });

    // Create notification
    await Notification.create({
      type: oldAssignee ? 'case_reassigned' : 'case_assigned',
      title: oldAssignee ? 'Case Reassigned' : 'Case Assigned',
      message: `Case ${dentalCase.caseNumber} has been assigned to ${user.fullName}`,
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      relatedUser: userId,
      targetUsers: [userId],
      targetAudience: ['all'],
    });

    emitToAll(oldAssignee ? 'case:reassigned' : 'case:assigned', {
      caseId: String(dentalCase._id),
      caseNumber: dentalCase.caseNumber,
      oldAssignee: oldAssignee ? String(oldAssignee) : null,
      newAssignee: userId,
      assignedTo: userId,
      assignedToName: user.fullName,
      timestamp: new Date(),
    });

    res.status(200).json({
      success: true,
      message: 'Case assigned successfully',
      case: dentalCase,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to assign case',
      error: error.message,
    });
  }
};

// Move case to next stage (forward-only)
exports.moveStage = async (req, res) => {
  try {
    const { stage } = req.body;

    const validStages = ['waiting', 'secretary', 'design', 'khart', 'finishing', 'completed', 'exited'];

    if (!validStages.includes(stage)) {
      return res.status(400).json({ message: 'Invalid stage' });
    }

    const dentalCase = await DentalCase.findById(req.params.id);

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    const oldStage = dentalCase.currentStage;
    const transition = assertForwardTransition(oldStage, stage);
    if (!transition.ok) {
      return res.status(400).json({ success: false, message: transition.message });
    }
    if (transition.same) {
      return res.status(200).json({
        success: true,
        message: 'Case already at this stage',
        case: dentalCase,
      });
    }

    dentalCase.currentStage = stage;

    // Sync status with stage for key transitions
    if (stage === 'completed') {
      dentalCase.status = 'completed';
    } else if (stage === 'exited') {
      dentalCase.status = 'exited';
    } else if (stage === 'waiting') {
      dentalCase.status = 'waiting';
    } else {
      // secretary | design | khart | finishing
      dentalCase.status = 'in_progress';
    }

    // Update stage timestamp
    if (stage !== 'waiting') {
      dentalCase.stageTimestamps[stage] = new Date();
    }

    await dentalCase.save();

    const payload = {
      success: true,
      message: 'Case moved to next stage',
      case: dentalCase,
    };
    res.status(200).json(payload);

    // Side effects after response — don't block the client
    void AuditLog.create({
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      action: 'moved_stage',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
      details: { oldValue: oldStage, newValue: stage },
    }).catch((err) => console.error('moveStage audit failed:', err.message));

    void Notification.create({
      type: 'case_moved',
      title: 'Case Stage Updated',
      message: `Case ${dentalCase.caseNumber} has moved from ${oldStage} to ${stage}`,
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      targetAudience: ['all'],
    }).catch((err) => console.error('moveStage notification failed:', err.message));

    emitToAll('case:moved-stage', {
      caseId: String(dentalCase._id),
      caseNumber: dentalCase.caseNumber,
      oldStage,
      newStage: stage,
      timestamp: new Date(),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to move case',
      error: error.message,
    });
  }
};

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeScanCode(raw) {
  let code = String(raw || '').trim();
  if (!code) return '';
  // Scanner may send a URL: .../s/CASE-xxx or query ?c=CASE-xxx
  try {
    if (/^https?:\/\//i.test(code)) {
      const u = new URL(code);
      const parts = u.pathname.split('/').filter(Boolean);
      const last = parts[parts.length - 1] || '';
      code = u.searchParams.get('c') || u.searchParams.get('case') || last || code;
    }
  } catch {
    /* keep raw */
  }
  // Strip control chars, bidi marks, Arabic harakat (keyboard-wedge junk)
  code = code
    .replace(/[\r\n\t]+/g, '')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .trim();
  return code;
}

/** Pull CASE-YYYY-NNNNN from messy wedge input (Arabic layout → }ٍُِ-2026-00015) */
function extractYearSeq(code) {
  const s = String(code || '');
  // Prefer explicit YEAR-SEQ
  let m = s.match(/(20\d{2})\D+(\d{3,8})/);
  if (m) return { year: m[1], seq: m[2].padStart(5, '0') };
  // Digits only fallback: 202600015
  m = s.replace(/\D/g, '').match(/(20\d{2})(\d{3,8})$/);
  if (m) return { year: m[1], seq: m[2].padStart(5, '0') };
  return null;
}

/** Build lookup candidates — handles Arabic keyboard wedge garbage before the year */
function caseNumberCandidates(raw) {
  const code = normalizeScanCode(raw);
  if (!code) return [];

  const out = new Set();
  const add = (v) => {
    const s = String(v || '').trim();
    if (!s) return;
    out.add(s);
    out.add(s.toUpperCase());
  };

  add(code);

  // Cleaned latin-ish form
  const asciiish = code.replace(/[^A-Za-z0-9\-]/g, '');
  add(asciiish);

  const ys = extractYearSeq(code) || extractYearSeq(asciiish);
  if (ys) {
    add(`CASE-${ys.year}-${ys.seq}`);
    add(`${ys.year}-${ys.seq}`);
  }

  // Prefix like CASE / أ / ا before year-seq
  const prefixed = code.match(/^([A-Za-z\u0600-\u06FF]+)?[-_\s]?(\d{4})[-_\s]?(\d{1,8})$/u);
  if (prefixed) {
    const year = prefixed[2];
    const seqRaw = prefixed[3];
    const seqPad = seqRaw.padStart(5, '0');
    add(`CASE-${year}-${seqPad}`);
    add(`CASE-${year}-${seqRaw}`);
  }

  return [...out];
}

async function findCaseByScanCode(raw) {
  const candidates = caseNumberCandidates(raw);
  if (!candidates.length) return null;

  // Prefer exact indexed lookups (unique caseNumber) before regex $or
  const exact = [
    ...new Set(
      candidates
        .map((c) => String(c || '').trim())
        .filter(Boolean)
        .flatMap((c) => [c, c.toUpperCase()])
    ),
  ];
  let dentalCase = await DentalCase.findOne({ caseNumber: { $in: exact } });
  if (dentalCase) return dentalCase;

  const or = exact.slice(0, 12).map((cn) => ({
    caseNumber: new RegExp(`^${escapeRegex(cn)}$`, 'i'),
  }));
  if (or.length) {
    dentalCase = await DentalCase.findOne({ $or: or });
    if (dentalCase) return dentalCase;
  }

  // Last resort: YEAR-SEQ → CASE-YYYY-NNNNN
  const ys = extractYearSeq(normalizeScanCode(raw));
  if (ys) {
    dentalCase = await DentalCase.findOne({
      caseNumber: `CASE-${ys.year}-${ys.seq}`,
    });
  }
  return dentalCase;
}

const STATION_TARGET = {
  // Scanner accounts: scanner1=reception, scanner2=design, scanner3=finishing
  design: 'design',
  finishing: 'finishing',
  reception: 'completed',
};

const STATION_LABEL_AR = {
  reception: 'سكان 1 — منتهية',
  design: 'سكان 2 — ديزاين',
  finishing: 'سكان 3 — فينيش',
};

function stationFromUserRole(role) {
  const r = String(role || '').toLowerCase();
  if (r === 'scanner1' || r === 'secretary') return 'reception';
  if (r === 'scanner2') return 'design';
  if (r === 'scanner3') return 'finishing';
  return null;
}

// POST /api/cases/scan — barcode/QR scan; station comes from scanner account role
exports.scanAtStation = async (req, res) => {
  try {
    const scannedRaw = normalizeScanCode(req.body?.caseNumber || req.body?.code || '');
    if (!scannedRaw) {
      return res.status(400).json({ success: false, message: 'رقم الحالة مطلوب' });
    }

    // Prefer station locked to the logged-in scanner/secretary role
    let station = stationFromUserRole(req.user?.role);
    if (!station && ['admin', 'designer', 'finisher'].includes(String(req.user?.role || ''))) {
      station = String(req.body?.station || '')
        .trim()
        .toLowerCase();
    }

    if (!station || !STATION_TARGET[station]) {
      return res.status(400).json({
        success: false,
        message: 'حساب السكان غير معروف أو المحطة غير صحيحة',
      });
    }

    const dentalCase = await findCaseByScanCode(scannedRaw);

    if (!dentalCase) {
      return res.status(404).json({
        success: false,
        message: `لم يتم العثور على حالة برقم: ${scannedRaw}`,
      });
    }

    const oldStage = String(dentalCase.currentStage || 'waiting');
    const targetStage = STATION_TARGET[station];

    const stationGate = assertStationTransition(station, oldStage, targetStage);
    if (!stationGate.ok) {
      return res.status(400).json({
        success: false,
        message: stationGate.message,
        case: {
          id: dentalCase._id,
          caseNumber: dentalCase.caseNumber,
          patientName: dentalCase.patientName,
          currentStage: oldStage,
        },
      });
    }

    // Already at target → acknowledge without error (re-scan OK)
    if (stationGate.same || oldStage === targetStage) {
      return res.status(200).json({
        success: true,
        alreadyAtStage: true,
        message: `الحالة ${dentalCase.caseNumber} موجودة بالفعل في ${STATION_LABEL_AR[station]}`,
        case: {
          id: dentalCase._id,
          caseNumber: dentalCase.caseNumber,
          patientName: dentalCase.patientName,
          currentStage: oldStage,
          caseType: dentalCase.caseType,
        },
      });
    }

    dentalCase.currentStage = targetStage;
    // Keep status in sync with stage
    if (targetStage === 'completed') {
      dentalCase.status = 'completed';
    } else if (targetStage === 'exited') {
      dentalCase.status = 'exited';
    } else if (targetStage === 'waiting') {
      dentalCase.status = 'waiting';
    } else {
      dentalCase.status = 'in_progress';
    }
    if (targetStage !== 'waiting') {
      if (!dentalCase.stageTimestamps) dentalCase.stageTimestamps = {};
      // Scans queued while offline carry the real scan time
      const { scanTimestamp } = require('../utils/scanTimestamp');
      dentalCase.stageTimestamps[targetStage] = scanTimestamp(req.body?.scannedAt);
      dentalCase.markModified('stageTimestamps');
    }

    await dentalCase.save();

    const responseCase = {
      id: dentalCase._id,
      _id: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      patientName: dentalCase.patientName,
      currentStage: targetStage,
      previousStage: oldStage,
      status: dentalCase.status,
      caseType: dentalCase.caseType,
      notes: dentalCase.notes,
      referringDoctor: dentalCase.referringDoctor,
      plyScanPath: dentalCase.plyScanPath,
      plyFileName: dentalCase.plyFileName,
      createdAt: dentalCase.createdAt,
      stageTimestamps: dentalCase.stageTimestamps,
    };

    res.status(200).json({
      success: true,
      message: `تم نقل ${dentalCase.caseNumber} إلى ${STATION_LABEL_AR[station]}`,
      case: responseCase,
    });

    // Side effects after response — keep scan snappy
    void AuditLog.create({
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      action: 'moved_stage',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
      details: {
        oldValue: oldStage,
        newValue: targetStage,
        notes: `station-scan:${station}`,
      },
    }).catch((err) => console.error('scanAtStation audit log failed:', err.message));

    void Notification.create({
      type: 'case_moved',
      title: 'Station Scan',
      message: `Case ${dentalCase.caseNumber} scanned at ${station}: ${oldStage} → ${targetStage}`,
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      targetAudience: ['all'],
    }).catch((err) => console.error('scanAtStation notification failed:', err.message));

    // Single socket event (avoid case:updated + moved-stage double refetch storms)
    emitToAll('case:moved-stage', {
      caseId: String(dentalCase._id),
      caseNumber: dentalCase.caseNumber,
      oldStage,
      newStage: targetStage,
      station,
      timestamp: new Date(),
    });

  } catch (error) {
    console.error('scanAtStation failed:', error);
    return res.status(500).json({
      success: false,
      message: 'فشل مسح الحالة',
      error: error.message,
    });
  }
};

// Complete case
exports.completeCase = async (req, res) => {
  try {
    const dentalCase = await DentalCase.findById(req.params.id);

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    const gate = assertCanComplete(dentalCase);
    if (!gate.ok) {
      return res.status(400).json({ success: false, message: gate.message });
    }
    if (gate.already) {
      return res.status(200).json({
        success: true,
        message: 'Case already completed',
        case: dentalCase,
      });
    }

    dentalCase.status = 'completed';
    dentalCase.currentStage = 'completed';
    dentalCase.stageTimestamps.completed = new Date();

    await dentalCase.save();

    // Create audit log
    await AuditLog.create({
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      action: 'completed',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
    });

    // Create notification
    await Notification.create({
      type: 'case_completed',
      title: 'Case Completed',
      message: `Case ${dentalCase.caseNumber} has been completed`,
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      targetAudience: ['all'],
    });

    emitToAll('case:completed', {
      caseId: String(dentalCase._id),
      caseNumber: dentalCase.caseNumber,
      completedBy: req.user.id,
      timestamp: new Date(),
    });

    res.status(200).json({
      success: true,
      message: 'Case completed successfully',
      case: dentalCase,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to complete case',
      error: error.message,
    });
  }
};

// Send completed case back for revision (secretary/admin)
exports.requestRevision = async (req, res) => {
  try {
    const dentalCase = await DentalCase.findById(req.params.id);

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    if (!['admin', 'secretary'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only admin or secretary can request revision' });
    }



    const isCompletedCase =
      dentalCase.currentStage === 'completed' || dentalCase.status === 'completed';
    if (!isCompletedCase) {
      return res.status(400).json({ message: 'Revision is only available for completed cases' });
    }

    if (dentalCase.status === 'exited') {
      return res.status(400).json({ message: 'Exited cases cannot be sent for revision' });
    }

    const prefix = '__META__\n';
    const raw = dentalCase.notes || '';
    let meta = parseNotesMeta(raw);
    if (!raw.startsWith(prefix) && raw.trim()) {
      meta = { ...meta, instructions: raw.slice(0, 8000) };
    }
    if (!meta || typeof meta !== 'object') meta = {};

    meta.uiStatusOverride = 'needs-revision';

    const oldStage = dentalCase.currentStage;
    dentalCase.notes = sanitizeNotesMetaString(`${prefix}${JSON.stringify(meta)}`);
    dentalCase.status = 'in_progress';
    dentalCase.currentStage = 'design';
    dentalCase.stageTimestamps.design = new Date();
    await dentalCase.save();

    await AuditLog.create({
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      action: 'reopened',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
      details: { oldValue: oldStage, newValue: 'design', notes: 'needs-revision' },
    });

    await Notification.create({
      type: 'case_moved',
      title: 'Case Needs Revision',
      message: `Case ${dentalCase.caseNumber} was sent back for revision by ${req.user.fullName}`,
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      relatedUser: req.user.id,
      targetAudience: ['all'],
    });

    emitToAll('case:moved-stage', {
      caseId: String(dentalCase._id),
      caseNumber: dentalCase.caseNumber,
      oldStage,
      newStage: dentalCase.currentStage,
      timestamp: new Date(),
    });
    emitCaseUpdated(dentalCase, req.user);

    return res.status(200).json({
      success: true,
      message: 'Case sent for revision successfully',
      case: dentalCase,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to request revision',
      error: error.message,
    });
  }
};

/**
 * Everything that happens when a case leaves the lab: frozen bill, stock, audit, live updates.
 * Shared by the exit button and the exit notebook.
 * allowUnfinished: close a case that never reached «منتهية» on the system (it already left on paper).
 */
async function performExit(
  dentalCase,
  user,
  { exitedAt = new Date(), allowUnfinished = false, notify = true, auditNote = '' } = {}
) {
  let note = auditNote;
  const exitGate = assertCanExit(dentalCase);
  if (!exitGate.ok) {
    if (!allowUnfinished || isExitedCase(dentalCase)) return exitGate;
    note = [auditNote, `خرجت من مرحلة ${dentalCase.currentStage}`].filter(Boolean).join(' — ');
    dentalCase.stageTimestamps.completed = exitedAt;
  }

  dentalCase.status = 'exited';
  dentalCase.currentStage = 'exited';
  dentalCase.stageTimestamps.exited = exitedAt;
  await stampOriginalEntryFromHistory(dentalCase);

  // Freeze doctor bill at exit (stop live reprice rewriting history)
  try {
    const DoctorPricing = require('../models/DoctorPricing');
    const {
      calculateCaseCostBreakdownAsync,
      mergePricesForDoctor,
      parseNotesMeta,
    } = require('../services/casePricingService');
    const meta = parseNotesMeta(dentalCase.notes || '');
    const doctorName = String(
      dentalCase.referringDoctor || meta.doctor || meta.doctorName || ''
    ).trim();
    const pricings = await DoctorPricing.find().lean();
    const doctorPrices = mergePricesForDoctor(pricings, doctorName);
    const breakdown = await calculateCaseCostBreakdownAsync(
      dentalCase.caseType,
      dentalCase.notes,
      doctorPrices
    );
    const liveTotal = Number(breakdown.total) || 0;
    const stored = Number(dentalCase.salaryAmount) || 0;
    const revenue = stored > 0 ? stored : liveTotal;
    dentalCase.salaryAmount = revenue;
    dentalCase.revenueAmount = revenue;
    dentalCase.billSnapshot = {
      doctorName,
      pricedAt: new Date().toISOString(),
      quantity: breakdown.quantity || 0,
      unitPrice: breakdown.unitPrice || 0,
      total: revenue,
      lines: breakdown.lines || [],
      priceSource: doctorPrices ? 'doctor-pricing' : 'lab-default',
    };
  } catch (priceErr) {
    console.warn('[exit] bill snapshot failed:', dentalCase?.caseNumber, priceErr?.message || priceErr);
    const revenue = Math.max(0, Number(dentalCase.salaryAmount) || 0);
    dentalCase.revenueAmount = revenue;
    dentalCase.billSnapshot = {
      total: revenue,
      pricedAt: new Date().toISOString(),
      priceSource: 'exit-fallback',
      lines: [],
    };
  }

  const revenue = Math.max(0, Number(dentalCase.revenueAmount || dentalCase.salaryAmount) || 0);

  try {
    const { consumeCaseMaterials, round2 } = require('../services/inventoryService');
    const consumeResult = await consumeCaseMaterials(dentalCase, user);
    const cogs =
      consumeResult && !consumeResult.skipped
        ? Number(consumeResult.totalCogs) || 0
        : 0;
    dentalCase.materialCost = round2(cogs);
    dentalCase.caseProfit = round2(revenue - cogs);
  } catch (invErr) {
    console.warn('[inventory] consume on exit failed:', dentalCase?.caseNumber, invErr?.message || invErr);
    dentalCase.materialCost = 0;
    dentalCase.caseProfit = revenue;
  }

  await dentalCase.save();

  await AuditLog.create({
    caseId: dentalCase._id,
    caseNumber: dentalCase.caseNumber,
    action: 'exited',
    performedBy: user.id,
    performedByName: user.fullName,
    ...(note ? { details: { notes: note } } : {}),
  });

  await Notification.create({
    type: 'case_exited',
    title: 'Case Exited',
    message: `Case ${dentalCase.caseNumber} has been exited by ${user.fullName}`,
    caseId: dentalCase._id,
    caseNumber: dentalCase.caseNumber,
    relatedUser: user.id,
    targetAudience: ['all'],
  });

  emitToAll('case:exited', {
    caseId: String(dentalCase._id),
    caseNumber: dentalCase.caseNumber,
    exitedBy: user.id,
    timestamp: new Date(),
  });
  emitCaseUpdated(dentalCase, user);

  if (notify) {
    try {
      const { notifyDoctorCaseStatus } = require('../services/whatsappService');
      notifyDoctorCaseStatus(dentalCase, 'exited').catch((err) =>
        console.warn('[whatsapp] exitCase notify failed:', dentalCase?.caseNumber, err?.message || err)
      );
    } catch (err) {
      console.warn('[whatsapp] exitCase notify setup failed:', dentalCase?.caseNumber, err?.message || err);
    }
  }

  return { ok: true };
}
exports.performExit = performExit;

// Exit completed case (secretary/admin)
exports.exitCase = async (req, res) => {
  try {
    const dentalCase = await DentalCase.findById(req.params.id);

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    if (!['admin', 'secretary'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only admin or secretary can exit cases' });
    }

    const result = await performExit(dentalCase, req.user);
    if (!result.ok) {
      return res.status(400).json({ success: false, message: result.message });
    }

    return res.status(200).json({
      success: true,
      message: 'Case exited successfully',
      case: dentalCase,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to exit case',
      error: error.message,
    });
  }
};

// Release case
exports.releaseCase = async (req, res) => {
  try {
    const dentalCase = await DentalCase.findById(req.params.id);

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    const oldAssignee = dentalCase.assignedTo;

    dentalCase.assignedTo = null;
    dentalCase.assignedAt = null;

    await dentalCase.save();

    // Create audit log
    await AuditLog.create({
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      action: 'released',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
      details: { oldValue: oldAssignee },
    });

    // Create notification
    await Notification.create({
      type: 'case_released',
      title: 'Case Released',
      message: `Case ${dentalCase.caseNumber} has been released`,
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      targetAudience: ['all'],
    });

    emitToAll('case:released', {
      caseId: String(dentalCase._id),
      caseNumber: dentalCase.caseNumber,
      releasedBy: req.user.id,
      timestamp: new Date(),
    });

    res.status(200).json({
      success: true,
      message: 'Case released successfully',
      case: dentalCase,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to release case',
      error: error.message,
    });
  }
};

// Update case (secretary: own created, designer/finisher: assigned case, admin: any)
exports.updateCase = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const dentalCase = await DentalCase.findById(req.params.id);

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    const previousDoctorKey = sameNameKey(dentalCase.referringDoctor || referringDoctorFromNotes(dentalCase.notes));
    const previousRequesterType = dentalCase.requesterType || 'doctor';
    const incoming = req.body && typeof req.body === 'object' ? req.body : {};
    const providedKeys = Object.keys(incoming).filter((k) => incoming[k] !== undefined);
    const requesterRetagOnly =
      providedKeys.includes('requesterType') &&
      providedKeys.every((k) => ['requesterType', 'referringDoctor', 'notes'].includes(k));

    // Exited cases: only admin may edit (financials use dedicated endpoint).
    // Secretary may still retag doctor/student/lab on exited cards.
    if (isExitedCase(dentalCase) && req.user.role !== 'admin' && !requesterRetagOnly) {
      return res.status(403).json({
        success: false,
        message: 'لا يمكن تعديل حالة خارجة — راجع الإدارة',
      });
    }

    if (requesterRetagOnly) {
      const nextType =
        incoming.requesterType === 'student'
          ? 'student'
          : incoming.requesterType === 'lab'
            ? 'lab'
            : 'doctor';
      const displayName = String(
        incoming.referringDoctor ||
          dentalCase.referringDoctor ||
          referringDoctorFromNotes(dentalCase.notes) ||
          ''
      ).trim();
      if (
        displayName &&
        mustPickFromList(req.user?.role, nextType) &&
        (nextType !== previousRequesterType || sameNameKey(displayName) !== previousDoctorKey) &&
        !(await findClientAccount(displayName, nextType))
      ) {
        return res.status(422).json({ success: false, code: 'CLIENT_NOT_IN_LIST', message: notInListMessage(nextType, displayName) });
      }
      const nextNotes = setRequesterTypeInNotes(
        dentalCase.notes || '',
        nextType,
        displayName ? { doctor: displayName } : {}
      );
      await persistRequesterType(
        dentalCase._id,
        nextType,
        nextNotes,
        displayName
      );
      const fresh = await DentalCase.findById(dentalCase._id).populate(
        'createdBy',
        'fullName email role'
      );
      emitCaseUpdated(fresh, req.user);
      return res.status(200).json({
        success: true,
        message: 'Case updated successfully',
        case: fresh,
      });
    }

    if (req.user.role === 'designer') {
      // Allow designer to edit any case; ownership is reassigned automatically on edit.
      const assignedTo = dentalCase.assignedTo ? dentalCase.assignedTo.toString() : null;
      if (!assignedTo || assignedTo !== req.user.id.toString()) {
        dentalCase.assignedTo = req.user.id;
        dentalCase.assignedAt = new Date();
      }
      if (dentalCase.status === 'waiting') {
        dentalCase.status = 'in_progress';
      }
    }

    if (req.user.role === 'finisher') {
      const assignedTo = dentalCase.assignedTo ? dentalCase.assignedTo.toString() : null;
      if (assignedTo && assignedTo !== req.user.id.toString()) {
        // Allow handover in finishing stage (designer -> finisher).
        if (dentalCase.currentStage !== 'finishing' && dentalCase.currentStage !== 'completed') {
          return res.status(403).json({ message: 'You can only edit cases assigned to you' });
        }
        dentalCase.assignedTo = req.user.id;
        dentalCase.assignedAt = new Date();
      }
      if (!assignedTo) {
        // Auto-claim on first finisher edit only when case is already in finishing stage.
        if (dentalCase.currentStage !== 'finishing' && dentalCase.currentStage !== 'completed') {
          return res.status(403).json({ message: 'Case must be in finishing stage first' });
        }
        dentalCase.assignedTo = req.user.id;
        dentalCase.assignedAt = new Date();
        if (dentalCase.status === 'waiting') {
          dentalCase.status = 'in_progress';
        }
      }
    }

    // Doctor may edit only their own cases before design starts
    // Exception: doctors may set priority (urgent/normal) on their cases at any stage
    if (isClientPortalRole(req.user.role)) {
      const meta = parseNotesMeta(dentalCase.notes || '');
      const linkedAccount =
        dentalCase.referringDoctorId &&
        String(dentalCase.referringDoctorId) === String(req.user.id);
      if (!linkedAccount && !caseBelongsToDoctor(dentalCase, req.user.fullName)) {
        return res.status(403).json({ message: 'يمكنك تعديل حالاتك فقط' });
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const providedKeys = Object.keys(body).filter((k) => body[k] !== undefined);
      const priorityOnly =
        providedKeys.length > 0 && providedKeys.every((k) => k === 'priority');

      if (!priorityOnly) {
        const stage = String(dentalCase.currentStage || '');
        if (stage !== 'waiting' && stage !== 'secretary') {
          return res.status(403).json({
            message: 'لا يمكن التعديل بعد دخول الحالة للديزاين',
          });
        }
      }
    }

    const {
      patientName,
      patientEmail,
      patientPhone,
      requesterType,
      salaryAmount,
      notes,
      caseType,
      priority,
      dueDate,
      stageTimestamps,
    } =
      req.body;

    const prevMetaForEntry = parseNotesMeta(dentalCase.notes || '');
    const prevCaseTypeForEntry = dentalCase.caseType;

    if (patientName !== undefined) dentalCase.patientName = patientName;
    if (patientEmail !== undefined) dentalCase.patientEmail = String(patientEmail).toLowerCase();
    if (patientPhone !== undefined) dentalCase.patientPhone = patientPhone;
    if (req.body?.studentNumber !== undefined && !isClientPortalRole(req.user?.role)) {
      const nextStudentNumber = normalizeStudentNumber(req.body.studentNumber);
      // Empty keeps old cases editable; a written number must be a real Egyptian mobile
      if (nextStudentNumber && !isValidStudentNumber(nextStudentNumber)) {
        return res.status(400).json({
          success: false,
          code: 'STUDENT_NUMBER_REQUIRED',
          message: STUDENT_NUMBER_REQUIRED_MESSAGE,
        });
      }
      dentalCase.studentNumber = nextStudentNumber;
    }
    if (requesterType !== undefined) {
      dentalCase.requesterType =
        requesterType === 'student' ? 'student' : requesterType === 'lab' ? 'lab' : 'doctor';
      dentalCase.notes = setRequesterTypeInNotes(dentalCase.notes || '', dentalCase.requesterType);
    }
    if (salaryAmount !== undefined) {
      const parsedSalary = Number(salaryAmount);
      if (!Number.isFinite(parsedSalary) || parsedSalary < 0) {
        return res.status(400).json({ message: 'salaryAmount must be a non-negative number' });
      }
      dentalCase.salaryAmount = parsedSalary;
    }
    if (notes !== undefined) {
      const prevMeta = parseNotesMeta(dentalCase.notes || '');
      const prevPlyPath = String(dentalCase.plyScanPath || prevMeta.plyScanPath || '').trim();
      const prevPlyName = String(dentalCase.plyFileName || prevMeta.plyFileName || '').trim();

      dentalCase.notes = sanitizeNotesMetaString(notes);
      dentalCase.referringDoctor = referringDoctorFromNotes(dentalCase.notes);

      // Never drop an uploaded scan when the client rebuilds notes without ply fields
      if (prevPlyPath) {
        const nextMeta = parseNotesMeta(dentalCase.notes || '');
        if (!nextMeta.plyScanPath) {
          nextMeta.plyScanPath = prevPlyPath;
          nextMeta.plyFileName = prevPlyName || nextMeta.plyFileName || '';
          dentalCase.notes = sanitizeNotesMetaString(`__META__\n${JSON.stringify(nextMeta)}`);
        }
        if (!dentalCase.plyScanPath) {
          dentalCase.plyScanPath = prevPlyPath;
          dentalCase.plyFileName = prevPlyName || dentalCase.plyFileName || '';
        }
      }
    }
    if (caseType !== undefined) dentalCase.caseType = caseType;
    dentalCase.notes = stampOriginalEntry(
      dentalCase.notes,
      dentalCase.caseType,
      prevMetaForEntry,
      prevCaseTypeForEntry
    );
    await stampOriginalEntryFromHistory(dentalCase, prevMetaForEntry, prevCaseTypeForEntry);
    if (priority !== undefined) {
      const allowed = ['low', 'normal', 'high', 'urgent'];
      const p = String(priority);
      if (!allowed.includes(p)) {
        return res.status(400).json({ message: 'Invalid priority' });
      }
      dentalCase.priority = p;
    }
    if (
      caseIsLab(dentalCase) ||
      req.user?.role === 'lab' ||
      String(dentalCase.requesterType || '').toLowerCase() === 'lab'
    ) {
      dentalCase.priority = 'normal';
    }
    if (dueDate !== undefined) dentalCase.dueDate = new Date(dueDate);

    if (stageTimestamps !== undefined && typeof stageTimestamps === 'object' && stageTimestamps !== null) {
      if (req.user.role !== 'admin') {
        return res.status(403).json({
          success: false,
          message: 'تعديل تواريخ المراحل متاح للإدارة فقط',
        });
      }
      if (!dentalCase.stageTimestamps) {
        dentalCase.stageTimestamps = {};
      }
      for (const [key, val] of Object.entries(stageTimestamps)) {
        dentalCase.stageTimestamps[key] = val ? new Date(String(val)) : null;
      }
      dentalCase.markModified('stageTimestamps');
    }

    // Exited cases: admin may fully edit; refresh frozen bill when work/price changes
    if (
      isExitedCase(dentalCase) &&
      req.user.role === 'admin' &&
      (caseType !== undefined || notes !== undefined || salaryAmount !== undefined)
    ) {
      try {
        const DoctorPricing = require('../models/DoctorPricing');
        const {
          calculateCaseCostBreakdownAsync,
          mergePricesForDoctor,
          parseNotesMeta,
        } = require('../services/casePricingService');
        const meta = parseNotesMeta(dentalCase.notes || '');
        const doctorName = String(
          dentalCase.referringDoctor || meta.doctor || meta.doctorName || ''
        ).trim();
        const workChanged = caseType !== undefined || notes !== undefined;
        let revenue = Math.max(0, Number(dentalCase.salaryAmount) || 0);
        let breakdown = { quantity: 0, unitPrice: 0, lines: [], total: revenue };

        if (workChanged && dentalCase.requesterType !== 'student') {
          const pricings = await DoctorPricing.find().lean();
          const doctorPrices = mergePricesForDoctor(pricings, doctorName);
          breakdown = await calculateCaseCostBreakdownAsync(
            dentalCase.caseType,
            dentalCase.notes,
            doctorPrices
          );
          const liveTotal = Number(breakdown.total) || 0;
          if (liveTotal > 0) {
            revenue = liveTotal;
            dentalCase.salaryAmount = revenue;
          }
          dentalCase.billSnapshot = {
            doctorName,
            pricedAt: new Date().toISOString(),
            quantity: breakdown.quantity || 0,
            unitPrice: breakdown.unitPrice || 0,
            total: revenue,
            lines: breakdown.lines || [],
            priceSource: doctorPrices ? 'doctor-pricing' : 'lab-default',
          };
        } else {
          dentalCase.billSnapshot = {
            ...(dentalCase.billSnapshot && typeof dentalCase.billSnapshot === 'object'
              ? dentalCase.billSnapshot
              : {}),
            doctorName:
              (dentalCase.billSnapshot && dentalCase.billSnapshot.doctorName) || doctorName,
            pricedAt: new Date().toISOString(),
            total: revenue,
          };
        }
        dentalCase.revenueAmount = revenue;
        dentalCase.markModified('billSnapshot');
        const cogs = Math.max(0, Number(dentalCase.materialCost) || 0);
        dentalCase.caseProfit = Math.round((revenue - cogs) * 100) / 100;
      } catch (priceErr) {
        console.warn(
          '[updateCase] exited bill refresh failed:',
          dentalCase?.caseNumber,
          priceErr?.message || priceErr
        );
      }
    }

    {
      const nextName = dentalCase.referringDoctor || referringDoctorFromNotes(dentalCase.notes);
      const nextType = dentalCase.requesterType || 'doctor';
      const changed = sameNameKey(nextName) !== previousDoctorKey || nextType !== previousRequesterType;
      if (nextName && changed && mustPickFromList(req.user?.role, nextType)) {
        const listed = await findClientAccount(nextName, nextType);
        if (!listed) {
          return res.status(422).json({ success: false, code: 'CLIENT_NOT_IN_LIST', message: notInListMessage(nextType, nextName) });
        }
        dentalCase.referringDoctorId = listed._id;
      }
    }

    const accountEnsure = isClientPortalRole(req.user?.role)
      ? null
      : await maybeEnsureClientAccount(
          req,
          dentalCase.referringDoctor || referringDoctorFromNotes(dentalCase.notes),
          dentalCase.requesterType || 'doctor'
        );
    if (isClientPortalRole(req.user?.role)) {
      dentalCase.referringDoctorId = req.user.id;
    } else if (accountEnsure?.user?._id) {
      dentalCase.referringDoctorId = accountEnsure.user._id;
    }

    await dentalCase.save();
    await dentalCase.populate('createdBy', 'fullName email role');

    void AuditLog.create({
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      action: 'updated',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
      details: { notes: 'case fields updated' },
    }).catch((err) => console.warn('updateCase audit failed:', err.message));

    emitCaseUpdated(dentalCase, req.user);

    res.status(200).json({
      success: true,
      message: 'Case updated successfully',
      case: presentCase(dentalCase),
      accountEnsure: accountEnsure
        ? {
            action: accountEnsure.action,
            email: accountEnsure.user?.email,
          }
        : undefined,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to update case',
      error: error.message,
    });
  }
};

// Update financial data (admin only)
exports.updateCaseFinancials = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const dentalCase = await DentalCase.findById(req.params.id);

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    const { salaryAmount, paymentStatus } = req.body;

    if (salaryAmount !== undefined) {
      const parsedSalary = Number(salaryAmount);
      if (!Number.isFinite(parsedSalary) || parsedSalary < 0) {
        return res.status(400).json({ message: 'salaryAmount must be a non-negative number' });
      }
      dentalCase.salaryAmount = parsedSalary;
      dentalCase.revenueAmount = parsedSalary;
      if (dentalCase.billSnapshot && typeof dentalCase.billSnapshot === 'object') {
        dentalCase.billSnapshot = {
          ...dentalCase.billSnapshot,
          total: parsedSalary,
          pricedAt: new Date(),
        };
      } else {
        dentalCase.billSnapshot = {
          total: parsedSalary,
          pricedAt: new Date(),
          priceSource: 'manual',
        };
      }
      const cogs = Number(dentalCase.materialCost) || 0;
      dentalCase.caseProfit = parsedSalary - cogs;
    }

    if (paymentStatus !== undefined) {
      if (!['paid', 'unpaid'].includes(paymentStatus)) {
        return res.status(400).json({ message: 'paymentStatus must be paid or unpaid' });
      }

      dentalCase.paymentStatus = paymentStatus;
      if (paymentStatus === 'paid') {
        dentalCase.paidAt = new Date();
        dentalCase.paidBy = req.user.id;
      } else {
        dentalCase.paidAt = null;
        dentalCase.paidBy = null;
      }
    }

    await dentalCase.save();

    // When marking paid, write a case-linked ledger row so cash history exists
    // without double-counting (linked rows are excluded from unallocated paid sum).
    if (paymentStatus === 'unpaid') {
      try {
        await DoctorPayment.deleteMany({ caseId: dentalCase._id, entryType: 'payment' });
      } catch (ledgerErr) {
        console.warn('Linked DoctorPayment delete failed:', ledgerErr.message);
      }
    }

    if (paymentStatus === 'paid') {
      try {
        const notesMeta = parseNotesMeta(dentalCase.notes || '');
        const doctorName =
          String(
            notesMeta.doctor ||
              notesMeta.doctorName ||
              dentalCase.referringDoctor ||
              ''
          ).trim() || 'غير محدد';
        const { frozenBillAmount } = require('../services/doctorBalanceService');
        const amount = frozenBillAmount(dentalCase) || Number(dentalCase.salaryAmount) || 0;
        if (amount > 0 && doctorName) {
          const existing = await DoctorPayment.findOne({
            caseId: dentalCase._id,
            entryType: 'payment',
          }).lean();
          if (!existing) {
            await DoctorPayment.create({
              doctorName,
              amount,
              entryType: 'payment',
              caseId: dentalCase._id,
              paymentDate: dentalCase.paidAt || new Date(),
              notes: `تسوية حالة ${dentalCase.caseNumber || dentalCase._id}`,
            });
          }
        }
      } catch (ledgerErr) {
        console.warn('Linked DoctorPayment create failed:', ledgerErr.message);
      }
    }

    await AuditLog.create({
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      action: 'financial_updated',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
      details: {
        newValue: {
          salaryAmount: dentalCase.salaryAmount,
          revenueAmount: dentalCase.revenueAmount,
          billedAmount: dentalCase.revenueAmount || dentalCase.salaryAmount,
          paymentStatus: dentalCase.paymentStatus,
        },
      },
    });

    emitCaseUpdated(dentalCase, req.user);

    res.status(200).json({
      success: true,
      message: 'Case financials updated successfully',
      case: dentalCase,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to update case financials',
      error: error.message,
    });
  }
};

// Delete case (secretary: own + not exited; admin: any)
exports.deleteCase = async (req, res) => {
  try {
    const dentalCase = await DentalCase.findById(req.params.id);

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    const role = req.user?.role;
    if (role === 'secretary') {
      const createdBy = normalizeDocId(dentalCase.createdBy);
      if (createdBy && createdBy !== String(req.user.id)) {
        return res.status(403).json({
          success: false,
          message: 'يمكنك حذف الحالات التي أنشأتها فقط',
        });
      }
      if (isExitedCase(dentalCase)) {
        return res.status(403).json({
          success: false,
          message: 'لا يمكن للسكرتير حذف حالة خارجة — راجع الإدارة',
        });
      }
    }

    const caseId = String(dentalCase._id);
    const caseNumber = dentalCase.caseNumber;
    void AuditLog.create({
      caseId: dentalCase._id,
      caseNumber,
      action: 'deleted',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
    }).catch((err) => console.warn('deleteCase audit failed:', err.message));
    await DentalCase.findByIdAndDelete(req.params.id);

    try {
      await Notification.deleteMany({ caseId: dentalCase._id });
    } catch (cleanupErr) {
      console.warn('deleteCase notification cleanup failed:', cleanupErr.message);
    }

    emitToAll('case:deleted', {
      caseId,
      caseNumber,
      timestamp: new Date(),
    });

    res.status(200).json({
      success: true,
      message: 'Case deleted successfully',
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to delete case',
      error: error.message,
    });
  }
};

// Reopen case
exports.reopenCase = async (req, res) => {
  try {
    const dentalCase = await DentalCase.findById(req.params.id);

    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    // Exited cases are financial history (frozen bill/revenue). Reopening one would let it
    // exit again with a new price in a different month. Use a new Redo/Modification case.
    if (isExitedCase(dentalCase)) {
      return res.status(409).json({
        success: false,
        message: 'الحالة خارجة ومتسجّلة في الحسابات — مينفعش تتفتح تاني. اعمل حالة جديدة (إعادة/تعديل) مربوطة بيها.',
      });
    }

    const oldStage = dentalCase.currentStage;
    dentalCase.status = 'in_progress';
    dentalCase.currentStage = 'design'; // Default to design stage

    await dentalCase.save();

    // Create audit log
    await AuditLog.create({
      caseId: dentalCase._id,
      caseNumber: dentalCase.caseNumber,
      action: 'reopened',
      performedBy: req.user.id,
      performedByName: req.user.fullName,
    });

    emitToAll('case:moved-stage', {
      caseId: String(dentalCase._id),
      caseNumber: dentalCase.caseNumber,
      oldStage,
      newStage: dentalCase.currentStage,
      timestamp: new Date(),
    });
    emitCaseUpdated(dentalCase, req.user);

    res.status(200).json({
      success: true,
      message: 'Case reopened successfully',
      case: dentalCase,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to reopen case',
      error: error.message,
    });
  }
};

// Upload PLY scan (secretary / admin) — path stored in notes meta
exports.uploadCasePly = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No scan file uploaded (.ply / .stl / .obj / .rar / .zip)' });
    }

    const dentalCase = await DentalCase.findById(req.params.id);
    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    const prefix = '__META__\n';
    const raw = dentalCase.notes || '';
    let meta = parseNotesMeta(raw);
    if (!raw.startsWith(prefix) && raw.trim()) {
      meta = { ...meta, instructions: raw.slice(0, 8000) };
    }
    if (!meta || typeof meta !== 'object') meta = {};

    let plyUrl = `/uploads/cases/${req.file.filename}`;
    try {
      const { r2Configured, putObjectBuffer } = require('../services/r2StorageService');
      if (r2Configured() && process.env.R2_PUBLIC_BASE_URL) {
        const fs = require('fs');
        const body = fs.readFileSync(req.file.path);
        const key = `cases/${dentalCase._id}/${req.file.filename}`;
        const stored = await putObjectBuffer(key, body, req.file.mimetype);
        plyUrl = stored.publicUrl;
        fs.unlink(req.file.path, () => {});
      }
    } catch (storageErr) {
      console.warn('[upload-ply] R2 failed, keeping disk copy', storageErr?.message || storageErr);
      plyUrl = `/uploads/cases/${req.file.filename}`;
    }

    meta.plyScanPath = plyUrl;
    meta.plyFileName = String(req.file.originalname || req.file.filename || '').slice(0, 280);

    dentalCase.notes = sanitizeNotesMetaString(`${prefix}${JSON.stringify(meta)}`);
    dentalCase.plyScanPath = meta.plyScanPath;
    dentalCase.plyFileName = meta.plyFileName;
    await dentalCase.save();

    emitCaseUpdated(dentalCase, req.user);

    return res.status(201).json({
      success: true,
      message: 'Scan file uploaded successfully',
      plyUrl: meta.plyScanPath,
      plyFileName: meta.plyFileName,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to upload PLY file',
      error: error.message,
    });
  }
};

/** Attach an external scan URL (Drive / WeTransfer / etc.) instead of uploading a file */
exports.setCasePlyLink = async (req, res) => {
  try {
    const rawUrl = String(req.body?.url ?? req.body?.plyUrl ?? '').trim();
    if (!rawUrl) {
      return res.status(400).json({ message: 'أدخل لينك السكان' });
    }
    if (rawUrl.length > 2000) {
      return res.status(400).json({ message: 'لينك السكان طويل جدًا' });
    }
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return res.status(400).json({ message: 'لينك غير صالح' });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return res.status(400).json({ message: 'اللينك لازم يبدأ بـ http أو https' });
    }
    if (!parsed.hostname) {
      return res.status(400).json({ message: 'لينك غير صالح' });
    }

    const dentalCase = await DentalCase.findById(req.params.id);
    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    const prefix = '__META__\n';
    const raw = dentalCase.notes || '';
    let meta = parseNotesMeta(raw);
    if (!raw.startsWith(prefix) && raw.trim()) {
      meta = { ...meta, instructions: raw.slice(0, 8000) };
    }
    if (!meta || typeof meta !== 'object') meta = {};

    const label =
      String(req.body?.fileName ?? req.body?.plyFileName ?? '').trim().slice(0, 280) ||
      parsed.hostname ||
      'لينك سكان';

    meta.plyScanPath = rawUrl;
    meta.plyFileName = label;

    dentalCase.notes = sanitizeNotesMetaString(`${prefix}${JSON.stringify(meta)}`);
    dentalCase.plyScanPath = rawUrl;
    dentalCase.plyFileName = label;
    await dentalCase.save();

    emitCaseUpdated(dentalCase, req.user);

    return res.status(200).json({
      success: true,
      message: 'تم حفظ لينك السكان',
      plyUrl: rawUrl,
      plyFileName: label,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to save scan link',
      error: error.message,
    });
  }
};

// Upload case design image (designer / finisher)
exports.uploadCaseImage = async (req, res) => {
  try {
    const dentalCase = await DentalCase.findById(req.params.id);
    if (!dentalCase) {
      return res.status(404).json({ message: 'Case not found' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'No image file uploaded' });
    }

    if (!['designer', 'finisher', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied for image upload' });
    }

    const assignedTo = dentalCase.assignedTo ? dentalCase.assignedTo.toString() : null;
    if (
      req.user.role !== 'admin' &&
      assignedTo &&
      assignedTo !== req.user.id.toString() &&
      !['finishing', 'completed'].includes(dentalCase.currentStage)
    ) {
      return res.status(403).json({ message: 'Case is assigned to another user' });
    }

    const imageUrl = `/uploads/cases/${req.file.filename}`;

    emitCaseUpdated(dentalCase, req.user);

    return res.status(201).json({
      success: true,
      message: 'Image uploaded successfully',
      imageUrl,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to upload image',
      error: error.message,
    });
  }
};

/**
 * Bill summary for one case (reception / admin): doctor, amount due, paid status,
 * and case-linked ledger payments. Amount = frozen snapshot at exit, else live price.
 */
exports.getCaseBill = async (req, res) => {
  try {
    const dentalCase = await DentalCase.findById(req.params.id).lean();
    if (!dentalCase) {
      return res.status(404).json({ success: false, message: 'Case not found' });
    }
    const meta = parseNotesMetaShared(dentalCase.notes || '');
    const doctorName = String(
      dentalCase.referringDoctor || meta.doctor || meta.doctorName || ''
    ).trim();
    const { frozenBillAmount, hasFrozenSnapshot } = require('../services/doctorBalanceService');

    let amount = 0;
    let source = 'none';
    const needsLive =
      !hasFrozenSnapshot(dentalCase) &&
      !(Number(dentalCase.salaryAmount) > 0) &&
      !isNonBillableCase(dentalCase.caseType, meta);

    // Run the independent queries in parallel — the modal was waiting on them one by one
    const [payments, pricings, materials] = await Promise.all([
      DoctorPayment.find({ caseId: dentalCase._id }).sort({ paymentDate: -1 }).lean(),
      needsLive ? DoctorPricing.find().lean() : Promise.resolve(null),
      needsLive ? loadActiveMaterials() : Promise.resolve(null),
    ]);

    if (hasFrozenSnapshot(dentalCase)) {
      amount = frozenBillAmount(dentalCase);
      source = 'frozen';
    } else if (Number(dentalCase.salaryAmount) > 0) {
      amount = Number(dentalCase.salaryAmount);
      source = 'manual';
    } else if (needsLive) {
      const labDefaults = materialsToDefaultPrices(materials);
      const doctorPrices = mergePricesForDoctor(pricings, doctorName);
      amount = calculateCaseCost(dentalCase.caseType, meta, doctorPrices, materials, labDefaults) || 0;
      source = 'live';
    }
    const paidTotal = payments
      .filter((p) => String(p.entryType || 'payment') !== 'charge')
      .reduce((s, p) => s + (Number(p.amount) || 0), 0);

    res.status(200).json({
      success: true,
      data: {
        caseId: String(dentalCase._id),
        caseNumber: dentalCase.caseNumber,
        patientName: dentalCase.patientName,
        doctorName,
        amount: Math.round(amount * 100) / 100,
        amountSource: source,
        nonBillable: isNonBillableCase(dentalCase.caseType, meta),
        paymentStatus: dentalCase.paymentStatus === 'paid' ? 'paid' : 'unpaid',
        paidAt: dentalCase.paidAt || null,
        paidTotal,
        currentStage: dentalCase.currentStage,
        payments: payments.map((p) => ({
          id: String(p._id),
          amount: Number(p.amount) || 0,
          entryType: String(p.entryType || 'payment'),
          paymentDate: p.paymentDate || null,
          notes: p.notes || '',
        })),
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to load case bill', error: error.message });
  }
};

/** GET /cases/doctor-name-check?name=… — "did you mean …?" while typing a doctor name. */
exports.doctorNameCheck = async (req, res) => {
  try {
    const name = String(req.query.name || '').trim();
    const decision = await checkDoctorName(name, false);
    res.status(200).json({ success: true, ...decision });
  } catch (error) {
    res.status(500).json({ success: false, message: 'تعذّر فحص اسم الدكتور' });
  }
};

/** GET /cases/doctor-duplicates — groups of doctor names that look like the same person. */
exports.doctorDuplicates = async (req, res) => {
  try {
    const names = await listKnownDoctorNames();
    const counts = await DentalCase.aggregate([
      { $group: { _id: '$referringDoctor', cases: { $sum: 1 } } },
    ]);
    const caseCount = new Map(counts.map((c) => [String(c._id || '').trim(), c.cases]));
    // Candidates: typos (similar spelling) AND names where one contains the other
    // ("فرزات" / "سامي فرزات") — the old matching treated those as one doctor.
    const { normalizeDoctorKey } = require('../utils/doctorName');
    const containsEachOther = (a, b) => {
      const ka = normalizeDoctorKey(a);
      const kb = normalizeDoctorKey(b);
      return ka && kb && ka !== kb && (ka.split(' ').every((w) => kb.split(' ').includes(w)) || kb.split(' ').every((w) => ka.split(' ').includes(w)));
    };
    const used = new Set();
    const groups = [];
    for (const name of names) {
      if (used.has(name)) continue;
      const pool = names.filter((n) => !used.has(n) && n !== name);
      const similar = [...new Set([...findSimilarDoctorNames(name, pool, { limit: 10 }), ...pool.filter((n) => containsEachOther(name, n))])];
      if (!similar.length) continue;
      const members = [name, ...similar];
      members.forEach((m) => used.add(m));
      groups.push(members.map((m) => ({ name: m, cases: caseCount.get(m) || 0 })));
    }
    res.status(200).json({ success: true, groups });
  } catch (error) {
    res.status(500).json({ success: false, message: 'تعذّر تجميع الأسماء المكررة' });
  }
};

/** POST /cases/doctor-merge {from, into, apply} — admin: preview (apply=false) or merge two client names. */
exports.doctorMerge = async (req, res) => {
  try {
    const { mergeClientNames } = require('../services/doctorMerge');
    const from = String(req.body?.from || '').trim();
    const into = String(req.body?.into || '').trim();
    const apply = req.body?.apply === true;
    const summary = await mergeClientNames({
      from,
      into,
      apply,
      admin: { _id: req.user.id, fullName: req.user.fullName },
      source: 'admin: possible duplicates',
    });
    res.status(200).json({ success: true, data: summary });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'تعذّر دمج الأسماء' });
  }
};
