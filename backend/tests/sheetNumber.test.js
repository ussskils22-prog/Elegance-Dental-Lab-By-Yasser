const { formatSheetNo, deliveryText, monthSequence } = require('../services/sheetNumber');

describe('printed sheet: number and delivery date', () => {
  test('3rd request of December → 3/12', () => {
    expect(formatSheetNo(3, 12)).toBe('3/12');
  });

  test('delivery date with and without time', () => {
    expect(deliveryText({ deliveryDate: '2026-12-05', deliveryTime: '14:00' })).toBe('05/12/2026 2:00 PM');
    expect(deliveryText({ deliveryDate: '2026-12-05' })).toBe('05/12/2026');
    expect(deliveryText({})).toBe('');
  });

  test('rank counts only earlier cases of the same Cairo month', async () => {
    const calls = [];
    const fake = { countDocuments: async (q) => { calls.push(q); return 2; } };
    const r = await monthSequence(fake, { _id: 'b', createdAt: '2026-12-02T10:00:00Z' });
    expect(r).toEqual({ seq: 3, month: 12 });
    expect(calls[0].$or[0].createdAt.$gte.toISOString()).toBe('2026-11-30T22:00:00.000Z'); // 1 Dec 00:00 Cairo
  });
});

describe('number given when the case is registered', () => {
  const { nextSheetNo } = require('../services/sheetNumber');
  const fakeModel = (already, stored) => ({
    countDocuments: async () => already,
    db: {
      collection: () => ({
        findOneAndUpdate: async (filter, pipeline) => {
          const add = pipeline[0].$set.seq.$add;
          const seq = Math.max(stored ?? 0, already) + add[1];
          return { value: { _id: filter._id, seq } };
        },
      }),
    },
  });

  test('first case of the month with 2 older cases already → 3/12', async () => {
    expect(await nextSheetNo(fakeModel(2, undefined), new Date('2026-12-02T10:00:00Z'))).toBe('3/12');
  });

  test('counter ahead of the count (a case was deleted) keeps going up', async () => {
    expect(await nextSheetNo(fakeModel(4, 7), new Date('2026-12-20T10:00:00Z'))).toBe('8/12');
  });

  test('the month key follows Cairo time', () => {
    const { monthOf } = require('../services/sheetNumber');
    expect(monthOf(new Date('2026-12-31T22:30:00Z')).key).toBe('2027-01'); // 00:30 on 1 Jan in Cairo
  });
});
