const mongoose = require('mongoose');

const dentalCaseSchema = new mongoose.Schema(
  {
    caseNumber: {
      type: String,
      unique: true,
      index: true,
      // Not `required`: value is assigned in `pre('validate')` before save.
    },
    /** Printed sheet number "request of the month/month" (e.g. 3/12), fixed on first print */
    sheetNo: { type: String, default: '' },
    /** Student cases: the student's number, required when reception registers the case */
    studentNumber: { type: String, default: '', trim: true },
    patientName: {
      type: String,
      required: [true, 'Patient name is required'],
      trim: true,
    },
    patientEmail: {
      type: String,
      default: '',
      lowercase: true,
    },
    patientPhone: {
      type: String,
      default: '',
    },
    requesterType: {
      type: String,
      enum: ['doctor', 'student', 'lab'],
      default: 'doctor',
      index: true,
    },
    notes: {
      type: String,
      default: '',
    },
    /** Uploaded 3D scan file path (e.g. /uploads/cases/xxx.ply) — durable, not only in notes meta */
    plyScanPath: {
      type: String,
      default: '',
      trim: true,
    },
    plyFileName: {
      type: String,
      default: '',
      trim: true,
    },
    /** Clinic referring doctor (indexed) — mirrors notes meta.doctor for fast list filters */
    referringDoctor: {
      type: String,
      default: '',
      trim: true,
      index: true,
    },
    /** Account that owns the case. Portal lists use this; the name is only a fallback. */
    referringDoctorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },

    // Workflow
    currentStage: {
      type: String,
      enum: ['waiting', 'secretary', 'design', 'khart', 'finishing', 'completed', 'exited'],
      default: 'waiting',
      index: true,
    },
    status: {
      type: String,
      enum: ['waiting', 'in_progress', 'completed', 'exited'],
      default: 'waiting',
      index: true,
    },

    // Assignment
    assignedTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    assignedAt: {
      type: Date,
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    // Priority & Type
    caseType: {
      type: String,
      required: [true, 'Case type is required'],
      trim: true,
    },
    priority: {
      type: String,
      enum: ['low', 'normal', 'high', 'urgent'],
      default: 'normal',
      index: true,
    },
    dueDate: {
      type: Date,
      required: [true, 'Due date is required'],
    },
    salaryAmount: {
      type: Number,
      default: 0,
      min: 0,
      // Doctor bill total (NOT employee payroll). Prefer revenueAmount / billSnapshot for finance reads.
    },
    /** Canonical billed/sell amount frozen at exit (= doctor invoice). Prefer this over salaryAmount. */
    revenueAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    /** Frozen bill lines + prices at exit (immutable history). */
    billSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    /**
     * First intake (work + units + color). Set once on create / first backfill.
     * Later secretary edits and Exocad sync must never overwrite this.
     */
    originalEntry: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    /** Material COGS snapshot at exit (from inventory avg cost × qty). */
    materialCost: {
      type: Number,
      default: 0,
      min: 0,
    },
    /** revenueAmount − materialCost at exit. */
    caseProfit: {
      type: Number,
      default: 0,
    },
    paymentStatus: {
      type: String,
      enum: ['unpaid', 'paid'],
      default: 'unpaid',
      index: true,
    },
    paidAt: {
      type: Date,
      default: null,
    },
    paidBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    // Timestamps for each stage
    stageTimestamps: {
      secretary: Date,
      design: Date,
      khart: Date,
      finishing: Date,
      completed: Date,
      exited: Date,
    },

    /**
     * Exocad sync. On SYNCED (active cases only): also overwrites notes meta
     * quantity/teeth and caseType (n) to match CAD-Data designed units/teeth.
     * Exited cases must not be mutated by sync.
     */
    exocad: {
      caseId: { type: String, default: '', index: true },
      doctorName: { type: String, default: '' },
      patientName: { type: String, default: '' },
      sourceFile: { type: String, default: '' },
      actualDesignedUnits: { type: Number, default: null },
      actualDesignedTeeth: { type: [String], default: undefined },
      unitsDifference: { type: Number, default: null },
      syncStatus: {
        type: String,
        enum: [
          '',
          'MATCHED',
          'NO_MATCH',
          'MULTIPLE_MATCHES',
          'NEEDS_REVIEW',
          'SYNCED',
          'SYNC_ERROR',
        ],
        default: '',
      },
      lastSyncedAt: { type: Date, default: null },
      lastSyncError: { type: String, default: '' },
      matchCandidateIds: { type: [String], default: undefined },
    },
  },
  { timestamps: true }
);

dentalCaseSchema.index({ 'exocad.caseId': 1 }, { sparse: true });

// Assign unique case number before save (avoid countDocuments+1: races, deletes, and dup keys).
dentalCaseSchema.pre('validate', async function (next) {
  try {
    if (!this.caseNumber || String(this.caseNumber).trim() === '') {
      const Model = this.constructor;
      const year = new Date().getFullYear();
      const prefix = `CASE-${year}-`;
      const esc = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const lastDoc = await Model.findOne({ caseNumber: new RegExp(`^${esc}\\d{5}$`) })
        .sort({ caseNumber: -1 })
        .select('caseNumber')
        .lean();

      let seq = 1;
      if (lastDoc?.caseNumber && lastDoc.caseNumber.startsWith(prefix)) {
        const tail = lastDoc.caseNumber.slice(prefix.length);
        seq = (parseInt(tail, 10) || 0) + 1;
      }

      let candidate = `${prefix}${String(seq).padStart(5, '0')}`;
      let guard = 0;
      while (guard < 200 && (await Model.exists({ caseNumber: candidate }))) {
        seq += 1;
        candidate = `${prefix}${String(seq).padStart(5, '0')}`;
        guard += 1;
      }
      if (guard >= 200) {
        return next(new Error('Could not assign a unique caseNumber'));
      }
      this.caseNumber = candidate;
    }
    // Sheet number "request of the month/month" (e.g. 3/12) from the moment the case is registered
    if (this.isNew && !this.sheetNo) {
      this.sheetNo = await require('../services/sheetNumber').nextSheetNo(this.constructor, new Date());
    }
    next();
  } catch (err) {
    next(err);
  }
});

dentalCaseSchema.pre('save', function (next) {
  if (!this.caseNumber || String(this.caseNumber).trim() === '') {
    return next(new Error('caseNumber was not generated'));
  }
  next();
});

dentalCaseSchema.index({ createdAt: -1 });
dentalCaseSchema.index({ currentStage: 1, createdAt: -1 });
dentalCaseSchema.index({ referringDoctor: 1, createdAt: -1 });
dentalCaseSchema.index({ referringDoctorId: 1, createdAt: -1 });

module.exports = mongoose.model('DentalCase', dentalCaseSchema);
