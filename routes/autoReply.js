const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../models/User');
const { scanLocationReviewsChunk } = require('../services/workers');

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

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, error: 'User not found.' });

    const loc = findLocation(user, businessId);
    if (!loc) return res.status(404).json({ success: false, error: 'Location not found.' });

    let state = BackfillState
      ? await BackfillState.findOne({ locationId: loc.locationId })
      : null;

    if (!state && BackfillState && loc.accountLocationPath) {
      state = await BackfillState.create({
        userId: user._id,
        locationId: loc.locationId,
        accountLocationPath: loc.accountLocationPath
      });
    }

    // Trigger an immediate first-page scan if this location hasn't been scanned yet
    if (state && !state.scanCompleted && !state.lastScannedAt && loc.accountLocationPath) {
      try {
        await scanLocationReviewsChunk(user, loc, state);
      } catch (scanErr) {
        console.error('[Auto-Reply Initial Scan Error]:', scanErr.message);
      }
    }

    let pendingCount = 0;
    let doneCount = 0;
    let failedCount = 0;

    if (ReviewJob) {
      [pendingCount, doneCount, failedCount] = await Promise.all([
        ReviewJob.countDocuments({ locationId: loc.locationId, status: { $in: ['pending', 'processing'] } }),
        ReviewJob.countDocuments({ locationId: loc.locationId, status: 'done' }),
        ReviewJob.countDocuments({ locationId: loc.locationId, status: 'failed' })
      ]);
    }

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
      }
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
