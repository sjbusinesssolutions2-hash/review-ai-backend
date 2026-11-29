const mongoose = require('mongoose');

const ReviewJobSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    locationId: { type: String, required: true },
    accountLocationPath: { type: String, required: true },
    reviewId: { type: String, required: true },
    reviewName: { type: String, required: true },
    reviewerName: { type: String, default: '' },
    starRating: { type: Number, default: 5 },
    comment: { type: String, default: '' },
    createTime: { type: Date, required: true },
    source: { type: String, enum: ['live', 'backfill'], default: 'backfill' },
    status: {
      type: String,
      enum: ['pending', 'processing', 'done', 'skipped', 'failed'],
      default: 'pending'
    },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: '' },
    processedAt: { type: Date, default: null }
  },
  { timestamps: true }
);

ReviewJobSchema.index({ locationId: 1, reviewId: 1 }, { unique: true });
ReviewJobSchema.index({ locationId: 1, status: 1, createTime: 1 });
ReviewJobSchema.index(
  { processedAt: 1 },
  { expireAfterSeconds: 60 * 60 * 24 * 30, partialFilterExpression: { status: { $in: ['done', 'skipped'] } } }
);

module.exports = mongoose.model('ReviewJob', ReviewJobSchema);
