const { normalizeStudentNumber, isValidStudentNumber } = require('../services/studentNumber');

describe('student number (Egyptian mobile, 11 digits)', () => {
  test('Arabic digits, spaces, dashes and country code are cleaned', () => {
    expect(normalizeStudentNumber(' ٠١٠٢٣٤٥٦٧٨٩ ')).toBe('01023456789');
    expect(normalizeStudentNumber('010 2345-6789')).toBe('01023456789');
    expect(normalizeStudentNumber('+201023456789')).toBe('01023456789');
    expect(normalizeStudentNumber('00201023456789')).toBe('01023456789');
  });

  test('valid Egyptian mobiles are accepted', () => {
    expect(isValidStudentNumber('01012345678')).toBe(true);
    expect(isValidStudentNumber('01112345678')).toBe(true);
    expect(isValidStudentNumber('01212345678')).toBe(true);
    expect(isValidStudentNumber('01512345678')).toBe(true);
    expect(isValidStudentNumber('٠١٥١٢٣٤٥٦٧٨')).toBe(true);
  });

  test('anything else is refused', () => {
    expect(isValidStudentNumber('0')).toBe(false);
    expect(isValidStudentNumber('')).toBe(false);
    expect(isValidStudentNumber(undefined)).toBe(false);
    expect(isValidStudentNumber('مفيش')).toBe(false);
    expect(isValidStudentNumber('0101234567')).toBe(false); // 10 digits
    expect(isValidStudentNumber('010123456789')).toBe(false); // 12 digits
    expect(isValidStudentNumber('01312345678')).toBe(false); // no 013 network
    expect(isValidStudentNumber('11012345678')).toBe(false);
  });
});
