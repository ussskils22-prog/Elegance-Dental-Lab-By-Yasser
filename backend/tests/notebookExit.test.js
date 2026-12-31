const {
  parseNotebookDate,
  parseNotebookText,
  materialFamily,
  nameSimilarity,
  matchNotebookRows,
  exitInstantForDay,
} = require('../services/notebookExit');

const NOW = new Date('2026-12-31T10:00:00Z');
const kase = (over) => ({
  id: 'a', doctor: 'سامح فوزي', patient: 'هالة كمال', caseType: 'Zircon (3)',
  quantity: 3, exited: false, createdDay: '2026-12-20', ...over,
});
const row = (over) => ({
  doctor: 'سامح فوزي', patient: 'هالة كمال', units: 3, type: 'ZR', note: '', uncertain: false, ...over,
});

describe('notebook date', () => {
  test('day/month takes the latest past year', () => {
    expect(parseNotebookDate('28/12', NOW)).toBe('2026-12-28');
    expect(parseNotebookDate('28-12', new Date('2027-01-02T10:00:00Z'))).toBe('2026-12-28');
    expect(parseNotebookDate('٢٨/١٢/٢٠٢٦', NOW)).toBe('2026-12-28');
  });
  test('impossible dates are refused', () => {
    expect(parseNotebookDate('31/2', NOW)).toBe('');
    expect(parseNotebookDate('hello', NOW)).toBe('');
  });
});

describe('notebook text', () => {
  test('reads pipe lines, date, Arabic digits, notes and unsure marks', () => {
    const out = parseNotebookText('التاريخ: 28/12\nسامح فوزي | هالة كمال | ٣ | ZR | إعادة\nلبنى (؟) | رامز | 1 | Emax |', NOW);
    expect(out.date).toBe('2026-12-28');
    expect(out.rows).toHaveLength(2);
    expect(out.rows[0]).toMatchObject({ doctor: 'سامح فوزي', units: 3, type: 'ZR', note: 'إعادة', uncertain: false });
    expect(out.rows[1]).toMatchObject({ doctor: 'لبنى', uncertain: true });
  });
  test('reads a markdown table with a row number', () => {
    const out = parseNotebookText('| # | الدكتور | المريض | العدد | النوع | ملاحظة |\n|---|---|---|---|---|---|\n| 1 | سامح | هالة | 3 | ZR | |', NOW);
    expect(out.rows).toEqual([expect.objectContaining({ doctor: 'سامح', patient: 'هالة', units: 3, type: 'ZR' })]);
  });
  test('reads rows copied from a rendered table and reports other lines', () => {
    const out = parseNotebookText('سامح\tهالة\t3\tZR\nكلام تاني', NOW);
    expect(out.rows).toHaveLength(1);
    expect(out.skipped).toEqual(['كلام تاني']);
  });
});

test('material families', () => {
  expect(materialFamily('ZR')).toBe('zircon');
  expect(materialFamily('German Zircon')).toBe('zircon');
  expect(materialFamily('Pmma Cad')).toBe('pmma');
  expect(materialFamily('DSD')).toBe('');
});

test('names: order, clinic words and short paper names', () => {
  expect(nameSimilarity('نجم معمل', 'معمل نجم')).toBe(1);
  expect(nameSimilarity('فوزي', 'سامح فوزي')).toBeGreaterThan(0.8);
  expect(nameSimilarity('معمل نجم', 'معمل شروق')).toBeLessThan(0.5);
});

describe('matching', () => {
  const one = (r, cases, date) => matchNotebookRows([r], cases, date)[0];

  test('a clear case is selected', () => {
    expect(one(row(), [kase(), kase({ id: 'b', patient: 'مروان عادل' })])).toMatchObject({ status: 'match', caseId: 'a' });
  });
  test('wrong units or type needs a person', () => {
    expect(one(row({ units: 9 }), [kase()])).toMatchObject({ status: 'review', caseId: null });
    expect(one(row({ type: 'PMMA' }), [kase()]).status).toBe('review');
  });
  test('two equal cases need a person', () => {
    expect(one(row(), [kase(), kase({ id: 'b' })]).status).toBe('review');
  });
  test('a word Claude was not sure about needs a person', () => {
    expect(one(row({ uncertain: true }), [kase()]).status).toBe('review');
  });
  test('a case registered after the notebook day is never pre-selected', () => {
    expect(one(row(), [kase({ createdDay: '2026-12-30' })], '2026-12-28').status).toBe('review');
  });
  test('already exited and unknown', () => {
    expect(one(row(), [kase({ exited: true })])).toMatchObject({ status: 'exited', exitedCaseId: 'a', caseId: null });
    expect(one(row({ doctor: 'زكريا', patient: 'بسنت' }), [kase()]).status).toBe('none');
  });
  test('open copy of a case that also left needs a person', () => {
    expect(one(row(), [kase(), kase({ id: 'b', exited: true })]).status).toBe('review');
  });
  test('two lines never take the same case', () => {
    expect(matchNotebookRows([row(), row()], [kase()]).map((r) => r.status)).toEqual(['review', 'review']);
  });
  test('redo note prefers the redo case', () => {
    const cases = [kase(), kase({ id: 'r', caseType: 'Redo - Zircon (3)' })];
    expect(one(row({ note: 'إعادة' }), cases).candidates[0].id).toBe('r');
  });
});

describe('exit day', () => {
  test('today is now, earlier is noon Cairo', () => {
    expect(exitInstantForDay('2026-12-31', NOW).at).toEqual(NOW);
    expect(exitInstantForDay('2026-12-28', NOW).at.toISOString()).toBe('2026-12-28T10:00:00.000Z');
  });
  test('future, very old and invalid are refused', () => {
    for (const d of ['2027-01-01', '2026-09-01', '2026-02-31', '', '28/12']) {
      expect(exitInstantForDay(d, NOW).ok).toBe(false);
    }
  });
});
