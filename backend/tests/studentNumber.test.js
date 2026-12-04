const { normalizeStudentNumber, isValidStudentNumber } = require('../services/studentNumber');

describe('student number', () => {
  test('Arabic digits become Latin and spaces are trimmed', () => {
    expect(normalizeStudentNumber(' ٠١٠٢٣٤٥٦٧٨٩ ')).toBe('01023456789');
    expect(normalizeStudentNumber('2021  ۱۲۳')).toBe('2021 123');
  });

  test('empty or digit-less values are refused', () => {
    expect(isValidStudentNumber('')).toBe(false);
    expect(isValidStudentNumber('   ')).toBe(false);
    expect(isValidStudentNumber(undefined)).toBe(false);
    expect(isValidStudentNumber('مفيش')).toBe(false);
  });

  test('any value with digits is accepted', () => {
    expect(isValidStudentNumber('٢٠٢١٤٥')).toBe(true);
    expect(isValidStudentNumber('01012345678')).toBe(true);
    expect(isValidStudentNumber('A-2031')).toBe(true);
  });
});
