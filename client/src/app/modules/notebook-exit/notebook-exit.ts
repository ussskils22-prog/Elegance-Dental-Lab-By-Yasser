import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import {
  CaseApiService,
  type NotebookCase,
  type NotebookExitResult,
  type NotebookRow,
} from '../../core/services/case-api.service';
import { TPipe } from '../../core/i18n/t.pipe';
import { BrandLockupComponent } from '../../shared/brand-lockup/brand-lockup';

/** A notebook line plus what the person decided about it. */
export type ReviewRow = NotebookRow & { chosenId: string; checked: boolean; search: string };

/** Sent to Claude with the photo, so its answer pastes straight into this screen. */
const CLAUDE_PROMPT = `دي صورة صفحة من دفتر خروج معمل أسنان. اقراها واكتبلي الحالات بس، من غير أي كلام تاني، جوه code block بالشكل ده:

التاريخ: يوم/شهر/سنة
الدكتور | المريض | العدد | النوع | ملاحظة

- كل حالة في سطر لوحدها، بنفس ترتيب الصفحة، وما تسيبش ولا سطر.
- النوع زي ما هو مكتوب: ZR أو PMMA أو Emax أو WAX أو DSD.
- الملاحظة زي «إعادة» أو «تعديل»، ولو مفيش سيبها فاضية.
- تجاهل علامات الصح والغلط والدواير.
- أي كلمة مش متأكد منها حط بعدها (؟)، وما تخمنش.`;

const STAGE_LABELS: Record<string, string> = {
  waiting: 'انتظار',
  secretary: 'استقبال',
  design: 'ديزاين',
  khart: 'خراطة',
  finishing: 'فينيش',
  completed: 'منتهية',
};

@Component({
  selector: 'app-notebook-exit',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, TPipe, BrandLockupComponent],
  templateUrl: './notebook-exit.html',
  styleUrls: ['./notebook-exit.css'],
})
export class NotebookExitComponent {
  private readonly api = inject(CaseApiService);

  readonly prompt = CLAUDE_PROMPT;
  readonly today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());

  text = '';
  notifyDoctors = false;
  readonly step = signal<'paste' | 'review' | 'done'>('paste');
  readonly busy = signal(false);
  readonly error = signal('');
  readonly copied = signal(false);
  readonly date = signal('');
  readonly rows = signal<ReviewRow[]>([]);
  readonly skipped = signal<string[]>([]);
  readonly truncated = signal(false);
  readonly results = signal<NotebookExitResult[]>([]);
  private readonly openCases = signal<NotebookCase[]>([]);
  private readonly caseById = computed(() => new Map(this.openCases().map((c) => [c.id, c])));

  readonly counts = computed(() => {
    const out = { match: 0, review: 0, exited: 0, none: 0 };
    for (const r of this.rows()) out[r.status]++;
    return out;
  });
  readonly selected = computed(() => this.rows().filter((r) => r.checked && r.chosenId));
  readonly selectedUnfinished = computed(
    () => this.selected().filter((r) => !this.caseOf(r.chosenId)?.completed).length
  );
  readonly failed = computed(() => this.results().filter((r) => !r.ok));

  caseOf(id: string): NotebookCase | undefined {
    return this.caseById().get(id);
  }

  stageLabel(c: NotebookCase): string {
    return STAGE_LABELS[c.stage] || c.stage;
  }

  caseLabel(c: NotebookCase): string {
    const no = c.sheetNo || c.caseNumber;
    return `${c.doctor} — ${c.patient} · ${c.caseType} · ${no} · ${this.stageLabel(c)}`;
  }

  /** Options for a line: the suggestions, or any open case once something is typed. */
  optionsFor(r: ReviewRow): NotebookCase[] {
    const words = r.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = words.length
      ? this.openCases()
          .filter((c) => {
            const hay = `${c.doctor} ${c.patient} ${c.caseNumber} ${c.sheetNo}`.toLowerCase();
            return words.every((w) => hay.includes(w));
          })
          .slice(0, 20)
      : r.candidates.map((c) => this.caseOf(c.id)).filter((c): c is NotebookCase => !!c);
    const chosen = this.caseOf(r.chosenId);
    return chosen && !list.includes(chosen) ? [chosen, ...list] : list;
  }

  async copyPrompt(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.prompt);
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 2500);
    } catch {
      this.error.set('المتصفح منع النسخ — انسخ النص بإيدك من المربع');
    }
  }

  preview(): void {
    if (!this.text.trim() || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.api.previewNotebookExit(this.text).subscribe({
      next: (res) => {
        this.openCases.set(res.openCases);
        const byId = this.caseById();
        this.rows.set(
          res.rows.map((r) => ({
            ...r,
            chosenId: r.caseId || '',
            // Unfinished cases always wait for a deliberate tick.
            checked: !!r.caseId && !!byId.get(r.caseId)?.completed,
            search: '',
          }))
        );
        this.date.set(res.date);
        this.skipped.set(res.skipped);
        this.truncated.set(res.truncated);
        this.step.set('review');
        this.busy.set(false);
      },
      error: (err: HttpErrorResponse) => this.fail(err),
    });
  }

  choose(r: ReviewRow, id: string): void {
    this.patch(r.index, { chosenId: id, checked: !!id });
  }

  toggle(r: ReviewRow, checked: boolean): void {
    this.patch(r.index, { checked });
  }

  setSearch(r: ReviewRow, search: string): void {
    this.patch(r.index, { search });
  }

  private patch(index: number, change: Partial<ReviewRow>): void {
    this.rows.update((rows) => rows.map((r) => (r.index === index ? { ...r, ...change } : r)));
  }

  isDuplicate(r: ReviewRow): boolean {
    return r.checked && !!r.chosenId && this.selected().filter((x) => x.chosenId === r.chosenId).length > 1;
  }

  readonly hasDuplicates = computed(() => {
    const ids = this.selected().map((r) => r.chosenId);
    return new Set(ids).size !== ids.length;
  });

  confirmExit(): void {
    const picked = this.selected();
    if (!picked.length || !this.date() || this.hasDuplicates() || this.busy()) return;
    const unfinished = this.selectedUnfinished();
    const question =
      `هتخرّج ${picked.length} حالة بتاريخ ${this.date()}.` +
      (unfinished ? `\nمنهم ${unfinished} لسه مش «منتهية» على السيستم، وهتتقفل وتخرج.` : '') +
      '\nالفاتورة هتتثبت والخامات هتتخصم. تأكيد؟';
    if (!confirm(question)) return;
    this.busy.set(true);
    this.error.set('');
    const items = picked.map((r) => ({
      caseId: r.chosenId,
      allowUnfinished: !this.caseOf(r.chosenId)?.completed,
    }));
    this.api.confirmNotebookExit(this.date(), items, this.notifyDoctors).subscribe({
      next: (res) => {
        this.results.set(res.results);
        this.step.set('done');
        this.busy.set(false);
      },
      error: (err: HttpErrorResponse) => this.fail(err),
    });
  }

  restart(): void {
    this.text = '';
    this.notifyDoctors = false;
    this.rows.set([]);
    this.results.set([]);
    this.error.set('');
    this.step.set('paste');
  }


  private fail(err: HttpErrorResponse): void {
    this.busy.set(false);
    this.error.set(err?.error?.message || 'السيستم مش بيرد — اتأكد من النت وجرب تاني');
  }
}
