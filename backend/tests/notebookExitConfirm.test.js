jest.mock('../models/DentalCase', () => ({ findById: jest.fn() }));
jest.mock('../models/MonthArchive', () => ({ findOne: jest.fn() }));
jest.mock('../models/AuditLog', () => ({
  create: jest.fn(),
  findOne: () => ({ select: () => ({ lean: async () => null }) }),
}));
jest.mock('../models/Notification', () => ({ create: jest.fn() }));
jest.mock('../models/DoctorPricing', () => ({ find: () => ({ lean: async () => [] }) }));
jest.mock('../models/Material', () => {
  const query = { sort: () => query, lean: async () => [] };
  return { find: () => query };
});
jest.mock('../services/inventoryService', () => ({
  consumeCaseMaterials: jest.fn(async () => ({ skipped: true })),
  round2: (n) => n,
}));
jest.mock('../services/whatsappService', () => ({ notifyDoctorCaseStatus: jest.fn(async () => {}) }));
jest.mock('../services/socketService', () => ({ emitToAll: jest.fn() }));

const DentalCase = require('../models/DentalCase');
const MonthArchive = require('../models/MonthArchive');
const AuditLog = require('../models/AuditLog');
const { notifyDoctorCaseStatus } = require('../services/whatsappService');
const { confirm } = require('../controllers/notebookExitController');
const { cairoDayKey } = require('../utils/cairoTime');

const ID = 'a'.repeat(24);
const today = cairoDayKey(new Date());
const doc = (stage) => ({
  _id: ID, caseNumber: 'CASE-1', caseType: 'Redo', notes: '', referringDoctor: 'x', salaryAmount: 500,
  currentStage: stage, status: stage === 'design' ? 'in_progress' : stage, stageTimestamps: {},
  originalEntry: { x: 1 }, save: jest.fn(async () => {}),
});
async function run(body) {
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await confirm({ body, user: { id: 'u', fullName: 'S' } }, res);
  return res;
}
let archived;
beforeEach(() => {
  jest.clearAllMocks();
  archived = null;
  MonthArchive.findOne.mockReturnValue({ select: () => ({ lean: async () => archived }) });
});

test('a finished case exits, with its bill frozen and no WhatsApp', async () => {
  const d = doc('completed');
  DentalCase.findById.mockResolvedValue(d);
  const res = await run({ date: today, items: [{ caseId: ID }, { caseId: ID }] });
  expect(res.body).toMatchObject({ exited: 1, results: [{ ok: true }] });
  expect(d).toMatchObject({ currentStage: 'exited', status: 'exited', revenueAmount: 500 });
  expect(d.save).toHaveBeenCalledTimes(1);
  expect(notifyDoctorCaseStatus).not.toHaveBeenCalled();
});

test('an unfinished case exits only when the person allowed it', async () => {
  const d = doc('design');
  DentalCase.findById.mockResolvedValue(d);
  let res = await run({ date: today, items: [{ caseId: ID }] });
  expect(res.body).toMatchObject({ exited: 0, results: [{ ok: false }] });
  expect(d.save).not.toHaveBeenCalled();
  res = await run({ date: today, items: [{ caseId: ID, allowUnfinished: true }] });
  expect(res.body.exited).toBe(1);
  expect(AuditLog.create.mock.calls[0][0].details.notes).toContain('design');
});

test('an exited case is never exited twice', async () => {
  const d = doc('exited');
  DentalCase.findById.mockResolvedValue(d);
  const res = await run({ date: today, items: [{ caseId: ID, allowUnfinished: true }] });
  expect(res.body.exited).toBe(0);
  expect(d.save).not.toHaveBeenCalled();
});

test('closed month and bad date stop everything', async () => {
  archived = { _id: 1 };
  expect((await run({ date: today, items: [{ caseId: ID }] })).code).toBe(409);
  expect((await run({ date: 'x', items: [{ caseId: ID }] })).code).toBe(400);
  expect(DentalCase.findById).not.toHaveBeenCalled();
});
