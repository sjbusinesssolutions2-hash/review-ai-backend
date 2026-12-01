const mongoose = require('mongoose');

const reviewSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  locationId: { type: String, required: true, index: true },
  reviewId: { type: String, required: true },
  reviewerName: { type: String, default: 'Google User' },
  starRating: { type: Number, min: 1, max: 5, default: 5 },
  comment: { type: String, default: '' },
  reply: { type: String, default: null },
  hasReply: { type: Boolean, default: false },
  updateTime: { type: Date, default: Date.now }
}, {
  timestamps: false,
  versionKey: false
});

// Prevent duplicate reviews per location and speed up paginated queries without heavy text indexes
reviewSchema.index({ locationId: 1, reviewId: 1 }, { unique: true });
reviewSchema.index({ locationId: 1, updateTime: -1, _id: -1 });
reviewSchema.index({ locationId: 1, hasReply: 1, starRating: 1, updateTime: -1 });
reviewSchema.index({ userId: 1, updateTime: -1 });

module.exports = mongoose.model('Review', reviewSchema);
