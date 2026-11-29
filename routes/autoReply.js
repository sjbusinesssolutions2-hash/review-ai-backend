const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../models/User');

// Reuse models registered in workers.js
const ReviewJob = mongoose.models.ReviewJob;
const BackfillState = mongoose.models.BackfillState;

function findLocation(user, businessId) {
  return (user.locations || []).find(
    (l) =>
      l.locationId === businessId ||
      l.accountLocationPath?.includes(businessId) ||
      l.locationId?.includes(businessId)
  );
}

// GET /api/auto-reply/status/:businessId?userId=...
router.get('/status/:businessId', async (req, res) => {
  try {
    const { userId } = req.query;
    const { businessId } = req.params;

    if (!userId) return res.status(400).json({ success: false, error: 'User ID is required.' });

    const user = await User.findById(userId).lean();
    if (!user) return res.status(404).json({ success: false, error: 'User not found.' });

    const loc = findLocation(user, businessId);
    if (!loc) return res.status(404).json({ success: false, error: 'Location not found.' });

    const state = BackfillState
      ? await BackfillState.findOne({ locationId: loc.locationId }).lean()
      : null;

    let pendingCount = 0;
    let doneCount = 0;
    let failedCount = 0;
    let recentJobs = [];

    if (ReviewJob) {
      [pendingCount, doneCount, failedCount, recentJobs] = await Promise.all([
        ReviewJob.countDocuments({ locationId: loc.locationId, status: { $in: ['pending', 'processing'] } }),
        ReviewJob.countDocuments({ locationId: loc.locationId, status: 'done' }),
        ReviewJob.countDocuments({ locationId: loc.locationId, status: 'failed' }),
        ReviewJob.find({ locationId: loc.locationId, status: 'done' })
          .sort({ processedAt: -1 })
          .limit(10)
          .select('reviewerName starRating comment source processedAt')
          .lean()
      ]);
    }

    // ~9 replies/min safe pacing -> ETA in minutes
    const etaMinutes = pendingCount > 0 ? Math.ceil(pendingCount / 9) : 0;

    res.json({
      success: true,
      location: {
        locationId: loc.locationId,
        locationName: loc.locationName || '',
        subscriptionStatus: loc.subscriptionStatus || 'free',
        subscribedAt: loc.subscribedAt || null,
        replyCredits: loc.replyCredits || 0,
        autoReplyEnabled: loc.autoReplyEnabled !== false
      },
      progress: {
        scanCompleted: Boolean(state?.scanCompleted),
        totalScanned: state?.totalScanned || 0,
        totalQueued: state?.totalQueued || 0,
        totalReplied: state?.totalReplied || doneCount,
        pendingCount,
        failedCount,
        etaMinutes,
        lastScannedAt: state?.lastScannedAt || null
      },
      recentJobs
    });
  } catch (err) {
    console.error('[Auto-Reply Status Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/auto-reply/toggle/:businessId
router.post('/toggle/:businessId', async (req, res) => {
  try {
    const { userId, autoReplyEnabled } = req.body;
    const { businessId } = req.params;

    if (!userId) return res.status(400).json({ success: false, error: 'User ID is required.' });

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, error: 'User not found.' });

    const loc = findLocation(user, businessId);
    if (!loc) return res.status(404).json({ success: false, error: 'Location not found.' });

    loc.autoReplyEnabled = Boolean(autoReplyEnabled);
    await user.save();

    res.json({ success: true, autoReplyEnabled: loc.autoReplyEnabled });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
