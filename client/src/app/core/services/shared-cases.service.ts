import { Injectable, signal } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

export interface DentalCase {
  id: string;
  caseNumber: string;
  priority: 'emergency' | 'normal' | 'low';
  patient: string;
  doctor: string;
  clinic: string;
  /** Branch from notes meta (doctor requests) */
  branch?: string;
  /** Request of the month / month, e.g. "3/12" */
  sheetNo?: string;
  /** Student cases: the student's number */
  studentNumber?: string;
  receivedDate: string;
  deliveryDate: string;
  /** Stored form values (YYYY-MM-DD, HH:mm 24h) — use these when editing, not the 12h display. */
  deliveryDateRaw?: string;
  deliveryTimeRaw?: string;
  enteredBy: string;
  requesterType?: 'doctor' | 'student' | 'lab';
  instructions: string;
  status:
    | 'pending'
    | 'in-progress'
    | 'needs-revision'
    | 'under-khart'
    | 'ready-for-finishing'
    | 'finished'
    | 'exited';
  /** Backend currentStage when available (waiting|design|khart|finishing|completed|exited|…) */
  currentStage?: string;
  designNotes: string;
  selectedFileName: string;
  designImages: string[]; // صور التصميم المرفوعة
  // تفاصيل العمل من السكرتيرية
  workType: string;
  workDetail: string;
  color: string;
  size: string;
  quantity: number;
  /** من الـ API (حفظ المريض) */
  patientEmail?: string;
  patientPhone?: string;
  salaryAmount?: number;
  /** حالة الدفع من السيرفر (paid / unpaid) */
  paymentStatus?: 'paid' | 'unpaid';
  finishingNotes?: string;
  /** مسار ملف المسح .ply (رابط كامل للعرض/التحميل) */
  plyScanUrl?: string;
  /** اسم الملف الأصلي للمسح */
  plyFileName?: string;
  /** امبرشن أو سكان */
  intakeType?: 'impression' | 'scan';
  /** من سجّل الحالة: سكرتارية / طباعة / دكتور */
  entrySource?: 'secretary' | 'print' | 'doctor';
  /** مخطط الأسنان FDI + خامة + جسر */
  teeth?: Array<{ fdi: string; material: string; groupId: string }>;
  exitedAt?: string;
  exitedAtRaw?: string;
  /** القيمة الخام لتاريخ الاستلام من قاعدة البيانات (لضمان عدم تغييره عند التعديل) */
  receivedDateRaw?: string;
  /** وقت إنشاء الحالة من الخادم (ISO) لعرض الساعة بشكل صحيح */
  createdAt?: string;
  /** رقم حالة التراي إن اللي اتعمل منها الفاينل */
  sourceTryInCaseNumber?: string;
  sourceTryInCaseId?: string;
  /** First intake before later edits (work + units) */
  originalEntry?: {
    workType: string;
    quantity: number;
    color: string;
    workDetail?: string;
  };
  /** Exocad: actual designed units (does not replace quantity) */
  exocadActualUnits?: number | null;
  exocadActualTeeth?: string[];
  exocadSyncStatus?: string;
  exocadUnitsDiff?: number | null;
}

@Injectable({
  providedIn: 'root',
})
export class SharedCasesService {
  private caseCounter = 8846;
  private readonly _cases = signal<DentalCase[]>([]);
  private readonly casesSubject = new BehaviorSubject<DentalCase[]>(this._cases());
  public readonly cases$ = this.casesSubject.asObservable();

  constructor() {}

  readonly cases = this._cases.asReadonly();

  /** استبدال القائمة بالكامل (مزامنة من الـ API). */
  setCasesFromServer(cases: DentalCase[]): void {
    this._cases.set(cases);
    this.emitCases();
  }

  // إضافة حالة جديدة من السكرتيرية
  addCaseFromSecretary(data: {
    doctor: string;
    patient: string;
    workType: string;
    workDetail: string;
    color: string;
    size: string;
    quantity: number;
    date: string;
    deliveryDate?: string;
    deliveryTime?: string;
    enteredBy: string;
  }): void {
    const formatTimeTo12Hour = (timeStr: string): string => {
      if (!timeStr) return '';
      const parts = timeStr.trim().split(':');
      if (parts.length < 2) return timeStr;
      let hour = parseInt(parts[0], 10);
      const minute = parts[1];
      if (isNaN(hour)) return timeStr;
      const ampm = hour >= 12 ? 'م' : 'ص';
      hour = hour % 12;
      hour = hour ? hour : 12;
      return `${hour}:${minute} ${ampm}`;
    };
    const deliveryInfo = data.deliveryDate ? `${data.deliveryDate}${data.deliveryTime ? ' ' + formatTimeTo12Hour(data.deliveryTime) : ''}` : '';
    const caseNumber = `LF-${this.caseCounter++}`;
    const newCase: DentalCase = {
      id: Math.random().toString(36).substr(2, 9),
      caseNumber,
      priority: 'normal',
      patient: data.patient,
      doctor: data.doctor,
      clinic: '', // يمكن تحديثها لاحقاً
      receivedDate: data.date,
      deliveryDate: deliveryInfo,
      enteredBy: data.enteredBy,
      instructions: `نوع العمل: ${data.workType} - ${data.workDetail}\nاللون: ${data.color}\nالحجم: ${data.size}\nالعدد: ${data.quantity}`,
      status: 'pending',
      designNotes: '',
      selectedFileName: '',
      designImages: [],
      // حفظ تفاصيل العمل
      workType: data.workType,
      workDetail: data.workDetail,
      color: data.color,
      size: data.size,
      quantity: data.quantity,
    };
    this._cases.update((cases) => [newCase, ...cases]);
    this.emitCases();
  }

  patchRequesterTypeByDoctor(name: string, requesterType: 'doctor' | 'student' | 'lab'): number {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return 0;
    let updated = 0;
    this._cases.update((rows) =>
      rows.map((row) => {
        if (String(row.doctor || '').trim().toLowerCase() !== key) return row;
        updated += 1;
        return { ...row, requesterType };
      })
    );
    if (updated) this.emitCases();
    return updated;
  }

  // تحديث حالة
  updateCase(id: string, updatedCase: DentalCase): void {
    this._cases.update((cases) => cases.map((c) => (c.id === id ? updatedCase : c)));
    this.emitCases();
  }

  /** Fast local stage patch from socket — avoids full 1500-case refetch on every scan/move */
  patchCaseStage(
    caseId: string | undefined,
    caseNumber: string | undefined,
    newStage: string,
    backendStatus?: string
  ): boolean {
    const id = String(caseId || '').trim();
    const cn = String(caseNumber || '').trim().toLowerCase();
    const stage = String(newStage || '').trim().toLowerCase();
    if (!stage || (!id && !cn)) return false;

    let hit = false;
    this._cases.update((rows) =>
      rows.map((row) => {
        const match =
          (id && row.id === id) ||
          (cn && String(row.caseNumber || '').trim().toLowerCase() === cn);
        if (!match) return row;
        hit = true;
        return {
          ...row,
          currentStage: stage,
          status: this.uiStatusFromStage(stage, backendStatus, row.status),
        };
      })
    );
    if (hit) this.emitCases();
    return hit;
  }

  private uiStatusFromStage(
    stage: string,
    backendStatus: string | undefined,
    fallback: DentalCase['status']
  ): DentalCase['status'] {
    const s = String(backendStatus || '').toLowerCase();
    if (s === 'exited' || stage === 'exited') return 'exited';
    if (stage === 'completed' || s === 'completed') return 'finished';
    if (stage === 'finishing') return 'ready-for-finishing';
    if (stage === 'khart') return 'under-khart';
    if (stage === 'design') return 'in-progress';
    if (stage === 'waiting' || stage === 'secretary') return 'pending';
    return fallback;
  }

  // حذف حالة
  deleteCase(id: string): void {
    this._cases.update((cases) => cases.filter((c) => c.id !== id));
    this.emitCases();
  }

  // الحصول على حالة بواسطة ID
  getCaseById(id: string): DentalCase | undefined {
    return this._cases().find((c) => c.id === id);
  }

  // تحديث البيانات في الحالة الموجودة
  syncCase(updatedCase: DentalCase): void {
    this.updateCase(updatedCase.id, updatedCase);
    this.emitCases();
  }

  private emitCases(): void {
    this.casesSubject.next(this._cases());
  }
}
