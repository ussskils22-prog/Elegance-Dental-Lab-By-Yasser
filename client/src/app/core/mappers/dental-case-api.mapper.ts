import type { DentalCase } from '../services/shared-cases.service';
import { environment } from '../../../environments/environment';

const META_PREFIX = '__META__\n';
const MEDIA_BASE_URL = (environment.socketUrl || '').replace(/\/+$/, '');

export function normalizeCaseImageUrl(rawUrl: string): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  if (/^(https?:)?\/\//i.test(clean) || clean.startsWith('data:') || clean.startsWith('blob:')) {
    return clean;
  }
  const normalizedPath = clean.startsWith('/') ? clean : `/${clean}`;
  return `${MEDIA_BASE_URL}${normalizedPath}`;
}

/** مسار مخزّن على الخادم من رابط كامل أو نسبي (صور، PLY، …) */
export function toStoredCaseImagePath(rawUrl: string): string {
  const clean = String(rawUrl || '').trim();
  if (!clean || clean.startsWith('data:') || clean.startsWith('blob:')) return '';

  if (/^https?:\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean);
      // Our own uploads host → store pathname only
      if (MEDIA_BASE_URL && clean.startsWith(MEDIA_BASE_URL)) {
        return parsed.pathname || '';
      }
      // External scan links (Drive / WeTransfer / lab cloud) → keep full URL
      return clean;
    } catch {
      return '';
    }
  }

  return clean.startsWith('/') ? clean : `/${clean}`;
}

export function isExternalScanUrl(rawUrl: string | undefined | null): boolean {
  const clean = String(rawUrl || '').trim();
  return /^https?:\/\//i.test(clean);
}

export function sanitizeCaseImageListForStorage(images: string[] | undefined): string[] {
  if (!Array.isArray(images) || images.length === 0) return [];
  const unique = new Set<string>();
  for (const image of images) {
    const storedPath = toStoredCaseImagePath(image);
    if (!storedPath) continue;
    unique.add(storedPath);
  }
  return Array.from(unique);
}

export type RequesterType = 'doctor' | 'student' | 'lab';

export function normalizeRequesterType(value: unknown): RequesterType {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'student') return 'student';
  if (v === 'lab' || v === 'laboratory' || v === 'معمل') return 'lab';
  return 'doctor';
}

export type CaseMeta = {
  requesterType?: RequesterType;
  studentPrice?: number;
  doctor?: string;
  branch?: string;
  workDetail?: string;
  color?: string;
  size?: string;
  quantity?: number;
  deliveryDate?: string;
  deliveryTime?: string;
  receivedDate?: string;
  instructions?: string;
  designNotes?: string;
  selectedFileName?: string;
  designImages?: string[];
  finishingNotes?: string;
  uiStatusOverride?: 'in-progress' | 'under-khart' | 'needs-revision';
  plyScanPath?: string;
  plyFileName?: string;
  /** طريقة استلام الشغل من العيادة */
  intakeType?: 'impression' | 'scan';
  /** مصدر تسجيل الحالة */
  entrySource?: 'secretary' | 'print' | 'doctor';
  /**
   * مخطط الأسنان (FDI): خامة لكل سن + groupId للجسور المتصلة.
   * مثال: [{ fdi:'16', material:'Zircon', groupId:'g1' }, ...]
   */
  teeth?: Array<{ fdi: string; material: string; groupId: string }>;
  /** Case number of the try-in this final was spawned from */
  sourceTryInCaseNumber?: string;
  sourceTryInCaseId?: string;
  originalEntry?: {
    workType?: string;
    quantity?: number;
    color?: string;
    workDetail?: string;
  };
};

export type SecretaryCaseFormPayload = {
  requesterType?: RequesterType;
  studentPrice?: number;
  /** Student cases: the student's number */
  studentNumber?: string;
  doctor: string;
  patient: string;
  patientEmail?: string;
  patientPhone?: string;
  workType: string;
  workDetail: string;
  color: string;
  size: string;
  quantity: number;
  date: string;
  deliveryDate?: string;
  deliveryTime?: string;
  branch?: string;
  exitedAt?: string;
  intakeType?: 'impression' | 'scan';
  entrySource?: 'secretary' | 'print' | 'doctor';
  teeth?: Array<{ fdi: string; material: string; groupId: string }>;
  sourceTryInCaseNumber?: string;
  sourceTryInCaseId?: string;
  originalEntry?: {
    workType?: string;
    quantity?: number;
    color?: string;
    workDetail?: string;
  };
};

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
}

function parseMeta(notes: string | undefined): Record<string, unknown> {
  if (!notes) return {};
  const normalized = notes.replace(/^\uFEFF/, '');
  if (normalized.startsWith('__META__')) {
    return parseJsonObject(normalized.slice('__META__'.length).replace(/^\r?\n/, '')) || {};
  }
  return parseJsonObject(normalized) || {};
}

function stringifyMeta(meta: CaseMeta): string {
  return META_PREFIX + JSON.stringify(meta);
}

export function buildSecretaryNotes(
  form: SecretaryCaseFormPayload,
  plyPreserve?: { plyScanPath: string; plyFileName?: string }
): string {
  const meta: CaseMeta = {
    requesterType: normalizeRequesterType(form.requesterType),
    studentPrice: Number(form.studentPrice || 0),
    doctor: form.doctor,
    branch: (form.branch || '').trim(),
    workDetail: form.workDetail,
    color: form.color,
    size: form.size,
    quantity: form.quantity,
    deliveryDate: form.deliveryDate || '',
    deliveryTime: form.deliveryTime || '',
    receivedDate: form.date,
  };
  if (form.intakeType === 'impression' || form.intakeType === 'scan') {
    meta.intakeType = form.intakeType;
  }
  if (form.entrySource === 'secretary' || form.entrySource === 'print' || form.entrySource === 'doctor') {
    meta.entrySource = form.entrySource;
  }
  if (Array.isArray(form.teeth) && form.teeth.length) {
    meta.teeth = form.teeth
      .filter((t) => t && t.fdi && t.material && t.groupId)
      .map((t) => ({
        fdi: String(t.fdi),
        material: String(t.material),
        groupId: String(t.groupId),
      }));
  }
  if (form.sourceTryInCaseNumber?.trim()) {
    meta.sourceTryInCaseNumber = form.sourceTryInCaseNumber.trim();
  }
  if (form.sourceTryInCaseId?.trim()) {
    meta.sourceTryInCaseId = form.sourceTryInCaseId.trim();
  }
  if (form.originalEntry?.workType?.trim()) {
    meta.originalEntry = {
      workType: form.originalEntry.workType.trim(),
      quantity: Number(form.originalEntry.quantity) || 0,
      color: String(form.originalEntry.color || '').trim(),
      workDetail: String(form.originalEntry.workDetail || '').trim() || undefined,
    };
  }
  const path = plyPreserve?.plyScanPath?.trim();
  if (path) {
    meta.plyScanPath = path;
    meta.plyFileName = ((plyPreserve?.plyFileName ?? '') || '').trim().slice(0, 280) || '';
  }
  return stringifyMeta(meta);
}

export function buildDesignerNotesMeta(meta: CaseMeta): string {
  return stringifyMeta(meta);
}

/** "2:00 م" / "14:00" / "2:00 PM" → "14:00"; '' when it is not a time. */
function normalizeTimeHHmm(raw: string): string {
  const m = String(raw || '').trim().match(/^(\d{1,2}):(\d{2})\s*(ص|م|am|pm)?/i);
  if (!m) return '';
  let h = Math.min(23, Math.max(0, parseInt(m[1], 10)));
  const min = Math.min(59, Math.max(0, parseInt(m[2], 10)));
  const ap = String(m[3] || '').toLowerCase();
  if ((ap === 'م' || ap === 'pm') && h < 12) h += 12;
  if ((ap === 'ص' || ap === 'am') && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

export function buildDueIso(form: SecretaryCaseFormPayload): string {
  if (form.deliveryDate && /^\d{4}-\d{2}-\d{2}$/.test(form.deliveryDate)) {
    // A malformed time ("2:00 م") used to build an invalid date → "Invalid value" on save.
    const hhmm = normalizeTimeHHmm(form.deliveryTime || '') || '18:00';
    const d = new Date(`${form.deliveryDate}T${hhmm}:00`);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const d = new Date();
  d.setDate(d.getDate() + 7);
  return d.toISOString();
}

function snapshotOriginalEntry(
  form: Pick<SecretaryCaseFormPayload, 'workType' | 'quantity' | 'color' | 'workDetail' | 'originalEntry'>
): NonNullable<SecretaryCaseFormPayload['originalEntry']> | undefined {
  const existing = String(form.originalEntry?.workType || '').trim();
  if (existing) {
    return {
      workType: existing,
      quantity: Number(form.originalEntry?.quantity) || 0,
      color: String(form.originalEntry?.color || '').trim(),
      workDetail: String(form.originalEntry?.workDetail || '').trim() || undefined,
    };
  }
  const workType = String(form.workType || '').trim();
  if (!workType) return undefined;
  return {
    workType,
    quantity: Number(form.quantity) || 0,
    color: String(form.color || '').trim(),
    workDetail: String(form.workDetail || '').trim() || undefined,
  };
}

export function buildCreateCasePayload(
  form: SecretaryCaseFormPayload,
  plyPreserve?: { plyScanPath: string; plyFileName?: string }
): Record<string, unknown> {
  const email = (form.patientEmail || '').trim();
  const phone = (form.patientPhone || '').trim();
  const originalEntry = snapshotOriginalEntry(form);
  const payload: Record<string, unknown> = {
    patientName: (form.patient || '').trim(),
    patientEmail: email,
    patientPhone: phone,
    requesterType: normalizeRequesterType(form.requesterType),
    ...(form.studentNumber !== undefined ? { studentNumber: String(form.studentNumber).trim() } : {}),
    salaryAmount: Number(form.studentPrice || 0),
    caseType: (form.workType || '').trim(),
    priority: 'normal',
    dueDate: buildDueIso(form),
    notes: buildSecretaryNotes({ ...form, originalEntry }, plyPreserve),
    originalEntry,
  };

  if (form.exitedAt) {
    payload['stageTimestamps'] = {
      exited: new Date(form.exitedAt).toISOString()
    };
  }

  return payload;
}

export function formatTimeTo12Hour(timeStr: string): string {
  if (!timeStr) return '';
  const parts = timeStr.trim().split(':');
  if (parts.length < 2) return timeStr;
  let hour = parseInt(parts[0], 10);
  const minute = parts[1];
  if (isNaN(hour)) return timeStr;
  const ampm = hour >= 12 ? 'م' : 'ص';
  hour = hour % 12;
  hour = hour ? hour : 12; // 0 becomes 12
  return `${hour}:${minute} ${ampm}`;
}

export function mapApiCaseToDentalCase(doc: Record<string, unknown>): DentalCase {
  const id = String(doc['_id'] ?? doc['id'] ?? '');
  const meta = parseMeta(String(doc['notes'] ?? ''));
  const doctor = String(meta['doctor'] || meta['doctorName'] || doc['referringDoctor'] || '').trim();
  const workDetail = String(meta['workDetail'] ?? '');
  const color = String(meta['color'] ?? '');
  const size = String(meta['size'] ?? '');
  const quantityRaw = meta['quantity'];
  const quantity =
    typeof quantityRaw === 'number' && !Number.isNaN(quantityRaw)
      ? quantityRaw
      : quantityRaw !== undefined && quantityRaw !== null && quantityRaw !== '' && !Number.isNaN(Number(quantityRaw))
        ? Number(quantityRaw)
        : 1;
  const deliveryDate = String(meta['deliveryDate'] ?? '');
  const deliveryTime = String(meta['deliveryTime'] ?? '');
  const receivedDateMeta = String(meta['receivedDate'] ?? '');
  const createdAt = doc['createdAt'];
  const createdClock = (() => {
    if (!createdAt) return '';
    try {
      const d = new Date(String(createdAt));
      if (Number.isNaN(d.getTime())) return '';
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      return formatTimeTo12Hour(`${hh}:${mm}`);
    } catch {
      return '';
    }
  })();
  const receivedHasTime =
    /\d{1,2}:\d{2}/.test(receivedDateMeta) ||
    receivedDateMeta.includes('ص') ||
    receivedDateMeta.includes('م') ||
    /am|pm/i.test(receivedDateMeta);
  let receivedDisplay = receivedDateMeta;
  if (receivedDisplay && createdClock && !receivedHasTime) {
    // Doctor/secretary often store date-only; show request hour from createdAt.
    receivedDisplay = `${receivedDisplay} ${createdClock}`;
  } else if (!receivedDisplay && createdAt) {
    try {
      const d = new Date(String(createdAt));
      const datePart = d.toLocaleDateString('ar-EG-u-nu-latn', {
        day: 'numeric',
        month: 'numeric',
        year: 'numeric',
      });
      receivedDisplay = createdClock ? `${datePart} ${createdClock}` : datePart;
    } catch {
      receivedDisplay = '';
    }
  }
  let deliveryDisplay = '';
  if (deliveryDate) {
    deliveryDisplay = deliveryTime ? `${deliveryDate} ${formatTimeTo12Hour(deliveryTime)}` : deliveryDate;
  }
  const caseNumber = String(doc['caseNumber'] ?? '');
  const patientName = String(doc['patientName'] ?? '');
  const caseType = String(doc['caseType'] ?? '');
  const createdBy = doc['createdBy'] as Record<string, unknown> | undefined;
  const enteredBy =
    createdBy && typeof createdBy['fullName'] === 'string'
      ? String(createdBy['fullName'])
      : 'السكرتارية';
  const createdByRole =
    createdBy && typeof createdBy['role'] === 'string' ? String(createdBy['role']) : '';

  const instructionsLines = [
    doctor && `الطبيب: ${doctor}`,
    `نوع العمل: ${caseType}${workDetail ? ' — ' + workDetail : ''}`,
    color && `اللون: ${color}`,
    size && `الحجم: ${size}`,
    `العدد: ${quantity}`,
  ].filter(Boolean);
  const designImagesRaw = meta['designImages'];
  const designImages = Array.isArray(designImagesRaw)
    ? designImagesRaw
        .filter((v): v is string => typeof v === 'string')
        .map((v) => normalizeCaseImageUrl(v))
        .filter(Boolean)
    : [];
  const instructionsFromMeta = String(meta['instructions'] ?? '');
  const designNotes = String(meta['designNotes'] ?? '');
  const finishingNotes = String(meta['finishingNotes'] ?? '');
  const selectedFileName = String(meta['selectedFileName'] ?? '');
  const uiStatusOverride = String(meta['uiStatusOverride'] ?? '');
  const plyPathRaw = doc['plyScanPath'] || meta['plyScanPath'];
  const plyScanPath = typeof plyPathRaw === 'string' ? plyPathRaw.trim() : '';
  const plyFileName = String(doc['plyFileName'] ?? meta['plyFileName'] ?? '').trim();
  const plyScanUrl = plyScanPath ? normalizeCaseImageUrl(plyScanPath) : '';
  const intakeRaw = String(meta['intakeType'] ?? '').toLowerCase();
  const intakeType: 'impression' | 'scan' | undefined =
    intakeRaw === 'scan' ? 'scan' : intakeRaw === 'impression' ? 'impression' : undefined;
  const entryRaw = String(meta['entrySource'] ?? '').toLowerCase();
  let entrySource: 'secretary' | 'print' | 'doctor' | undefined =
    entryRaw === 'secretary' || entryRaw === 'print' || entryRaw === 'doctor'
      ? (entryRaw as 'secretary' | 'print' | 'doctor')
      : undefined;
  if (!entrySource) {
    if (createdByRole === 'doctor' || createdByRole === 'student' || createdByRole === 'lab') {
      entrySource = 'doctor';
    }
    else if (createdByRole === 'secretary') entrySource = 'secretary';
    else if (createdByRole === 'requester') entrySource = 'print';
  }
  const fieldRequester = String(doc['requesterType'] || '').trim().toLowerCase();
  const metaRequester = String(meta['requesterType'] || meta['clientKind'] || '')
    .trim()
    .toLowerCase();
  const requesterType = normalizeRequesterType(
    metaRequester === 'student' || metaRequester === 'lab'
      ? metaRequester
      : fieldRequester === 'student' || fieldRequester === 'lab'
        ? fieldRequester
        : fieldRequester || metaRequester
  );
  const teethRaw = meta['teeth'];
  const teeth = Array.isArray(teethRaw)
    ? teethRaw
        .map((t) => {
          if (!t || typeof t !== 'object') return null;
          const row = t as Record<string, unknown>;
          const fdi = String(row['fdi'] ?? '').trim();
          const material = String(row['material'] ?? '').trim();
          const groupId = String(row['groupId'] ?? '').trim();
          if (!fdi || !material || !groupId) return null;
          return { fdi, material, groupId };
        })
        .filter((t): t is { fdi: string; material: string; groupId: string } => !!t)
    : undefined;
  const salaryAmountRaw = doc['salaryAmount'];
  const salaryAmount =
    typeof salaryAmountRaw === 'number' && !Number.isNaN(salaryAmountRaw)
      ? salaryAmountRaw
      : Number(salaryAmountRaw) || Number(meta['studentPrice'] || 0);

  const stageTimestamps = doc['stageTimestamps'] as Record<string, string> | undefined;
  const exitedAtRaw = stageTimestamps?.['exited'] || doc['updatedAt'];
  let exitedDisplay = '';
  if (exitedAtRaw && mapUiStatus(doc, uiStatusOverride) === 'exited') {
    try {
      const d = new Date(String(exitedAtRaw));
      const datePart = d.toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'numeric', year: 'numeric' });
      const timePart = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
      exitedDisplay = `${datePart} ${timePart.replace('AM', 'ص').replace('PM', 'م')}`;
    } catch {
      exitedDisplay = '';
    }
  }

  return {
    id,
    caseNumber,
    priority:
      requesterType === 'lab'
        ? 'normal'
        : mapPriorityFromApi(String(doc['priority'] ?? 'normal')),
    patient: patientName,
    doctor,
    clinic: String(meta['branch'] ?? ''),
    branch: String(meta['branch'] ?? ''),
    sheetNo: String(doc['sheetNo'] ?? ''),
    studentNumber: String(doc['studentNumber'] ?? ''),
    receivedDate: receivedDisplay || caseNumber,
    receivedDateRaw: receivedDateMeta || undefined,
    createdAt: createdAt ? String(createdAt) : undefined,
    deliveryDate: deliveryDisplay,
    deliveryDateRaw: deliveryDate,
    deliveryTimeRaw: deliveryTime,
    enteredBy,
    requesterType,
    instructions: instructionsFromMeta || instructionsLines.join('\n'),
    status: mapUiStatus(doc, uiStatusOverride),
    currentStage: String(doc['currentStage'] ?? ''),
    designNotes,
    selectedFileName,
    designImages,
    workType: caseType,
    workDetail,
    color,
    size,
    quantity,
    patientEmail: String(doc['patientEmail'] ?? ''),
    patientPhone: String(doc['patientPhone'] ?? ''),
    salaryAmount,
    paymentStatus: String(doc['paymentStatus'] ?? 'unpaid') === 'paid' ? 'paid' : 'unpaid',
    finishingNotes,
    plyScanUrl: plyScanUrl || undefined,
    plyFileName: plyFileName || undefined,
    intakeType,
    entrySource,
    teeth,
    exitedAt: exitedDisplay || undefined,
    exitedAtRaw: exitedAtRaw ? String(exitedAtRaw) : undefined,
    sourceTryInCaseNumber: String(meta['sourceTryInCaseNumber'] ?? '').trim() || undefined,
    sourceTryInCaseId: String(meta['sourceTryInCaseId'] ?? '').trim() || undefined,
    originalEntry: mapOriginalEntry(doc['originalEntry']) || mapOriginalEntry(meta['originalEntry']),
    ...(() => {
      const ex = (doc['exocad'] || {}) as Record<string, unknown>;
      const actual = ex['actualDesignedUnits'];
      const actualN =
        typeof actual === 'number' && Number.isFinite(actual)
          ? actual
          : actual != null && actual !== '' && Number.isFinite(Number(actual))
            ? Number(actual)
            : null;
      const teethArr = Array.isArray(ex['actualDesignedTeeth'])
        ? (ex['actualDesignedTeeth'] as unknown[]).map((t) => String(t))
        : [];
      return {
        exocadActualUnits: actualN,
        exocadActualTeeth: teethArr,
        exocadSyncStatus: String(ex['syncStatus'] ?? '') || undefined,
        exocadUnitsDiff:
          actualN != null && Number.isFinite(quantity) ? actualN - Number(quantity) : null,
      };
    })(),
  };
}

function mapOriginalEntry(raw: unknown): DentalCase['originalEntry'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  const nested =
    row['originalEntry'] && typeof row['originalEntry'] === 'object' && !Array.isArray(row['originalEntry'])
      ? (row['originalEntry'] as Record<string, unknown>)
      : row;
  const workType = String(nested['workType'] ?? '').trim();
  if (!workType) return undefined;
  const quantity = Number(nested['quantity']);
  return {
    workType,
    quantity: Number.isFinite(quantity) ? quantity : 0,
    color: String(nested['color'] ?? '').trim(),
    workDetail: String(nested['workDetail'] ?? '').trim() || undefined,
  };
}

function mapPriorityFromApi(p: string): DentalCase['priority'] {
  if (p === 'urgent' || p === 'high') return 'emergency';
  if (p === 'low') return 'low';
  return 'normal';
}

function mapUiStatus(doc: Record<string, unknown>, uiStatusOverride: string): DentalCase['status'] {
  const s = String(doc['status'] ?? '');
  const stage = String(doc['currentStage'] ?? '');
  if (s === 'exited' || stage === 'exited') return 'exited';
  if (uiStatusOverride === 'needs-revision') return 'needs-revision';
  // Prefer currentStage — status can lag after station scans
  if (stage === 'completed') return 'finished';
  if (stage === 'finishing') return 'ready-for-finishing';
  if (stage === 'khart') return 'under-khart';
  if (stage === 'design' && uiStatusOverride === 'under-khart') return 'under-khart';
  if (stage === 'design') return 'in-progress';
  if (stage === 'waiting' || stage === 'secretary') return 'pending';
  if (s === 'completed') return 'finished';
  return 'pending';
}
