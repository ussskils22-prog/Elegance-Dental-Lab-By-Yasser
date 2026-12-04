/**
 * Student number written by reception when registering a student case.
 * A student case cannot be created without it.
 */

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

/** Latin digits, no extra spaces. */
function normalizeStudentNumber(value) {
  return String(value ?? '')
    .replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(PERSIAN_DIGITS.indexOf(d)))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

/** A usable student number has at least one digit. */
function isValidStudentNumber(value) {
  return /\d/.test(normalizeStudentNumber(value));
}

const STUDENT_NUMBER_REQUIRED_MESSAGE = 'لازم تكتب رقم الطالب — الريكويست مش هيتسجل من غيره';

module.exports = { normalizeStudentNumber, isValidStudentNumber, STUDENT_NUMBER_REQUIRED_MESSAGE };
