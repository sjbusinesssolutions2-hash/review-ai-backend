const mongoose = require('mongoose');

const BackfillStateSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    locationId: { type: String, required: true, unique: true },
    accountLocationPath: { type: String, required: true },
    nextPageToken: { type: String, default: null },
    scanCompleted: { type: Boolean, default: false },
    totalScanned: { type: Number, default: 0 },
    totalQueued: { type: Number, default: 0 },
    totalReplied: { type: Number, default: 0 },
    lastScannedAt: { type: Date, default: null },
    lastError: { type: String, default: '' }
  },
  { timestamps: true }
);

module.exports = mongoose.model('BackfillState', BackfillStateSchema);
