/**
 * Student number written by reception when registering a student case:
 * the student's Egyptian mobile number, 11 digits (010 / 011 / 012 / 015 + 8 digits).
 * A student case cannot be created without it.
 */

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

/** Latin digits only (spaces, dashes and +20 / 0020 country code removed). */
function normalizeStudentNumber(value) {
  let digits = String(value ?? '')
    .replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(PERSIAN_DIGITS.indexOf(d)))
    .replace(/\D/g, '')
    .slice(0, 20);
  if (/^0020(1\d{9})$/.test(digits)) digits = '0' + digits.slice(4);
  else if (/^20(1\d{9})$/.test(digits)) digits = '0' + digits.slice(2);
  return digits;
}

/** Egyptian mobile: 11 digits starting with 010, 011, 012 or 015. */
function isValidStudentNumber(value) {
  return /^01[0125]\d{8}$/.test(normalizeStudentNumber(value));
}

const STUDENT_NUMBER_REQUIRED_MESSAGE =
  'رقم الطالب لازم يكون رقم موبايل مصري 11 رقم (يبدأ بـ 010 أو 011 أو 012 أو 015) — الريكويست مش هيتسجل من غيره';

module.exports = { normalizeStudentNumber, isValidStudentNumber, STUDENT_NUMBER_REQUIRED_MESSAGE };
