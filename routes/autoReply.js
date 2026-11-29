const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../models/User');
const { getValidAccessToken } = require('../services/gbpService');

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

async function countLiveUnrepliedReviews(user, loc) {
  if (!loc?.accountLocationPath) return 0;
  try {
    const accessToken = await getValidAccessToken(user);
    if (!accessToken) return 0;

    const res = await fetch(
      `https://mybusiness.googleapis.com/v4/${loc.accountLocationPath}/reviews?pageSize=50`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        }
      }
    );

    if (!res.ok) return 0;
    const data = await res.json();
    const reviews = data.reviews || [];
    return reviews.filter((r) => !(r.reviewReply && r.reviewReply.comment)).length;
  } catch (_) {
    return 0;
  }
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

    const state = BackfillState
      ? await BackfillState.findOne({ locationId: loc.locationId }).lean()
      : null;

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

    // If no queue jobs exist yet in DB, show live unreplied count from Google so the UI matches Reviews
    if (pendingCount === 0 && doneCount === 0 && !state?.scanCompleted) {
      pendingCount = await countLiveUnrepliedReviews(user, loc);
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
        totalQueued: state?.totalQueued || pendingCount,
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
