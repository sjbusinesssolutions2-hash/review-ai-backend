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

async function fetchUnrepliedCountFromGoogle(user, loc) {
  const parentPath = loc.accountLocationPath || loc.locationId;
  if (!parentPath) return 0;

  try {
    const accessToken = (await getValidAccessToken(user)) || user.accessToken;
    if (!accessToken) return 0;

    let totalUnreplied = 0;
    let pageToken = null;

    do {
      const params = new URLSearchParams({ pageSize: '50' });
      if (pageToken) params.set('pageToken', pageToken);

      const response = await fetch(
        `https://mybusiness.googleapis.com/v4/${parentPath}/reviews?${params.toString()}`,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );

      if (!response.ok) break;

      const data = await response.json();
      const reviews = data.reviews || [];
      totalUnreplied += reviews.filter((r) => !(r.reviewReply && r.reviewReply.comment)).length;
      pageToken = data.nextPageToken || null;
    } while (pageToken);

    return totalUnreplied;
  } catch (err) {
    console.warn('[API /auto-reply/status] Google unreplied count error:', err.message);
    return 0;
  }
}

// GET /api/auto-reply/status/:businessId?userId=...
router.get('/status/:businessId', async (req, res) => {
  try {
    const { userId } = req.query;
    const { businessId } = req.params;

    if (!userId) {
      return res.status(400).json({ success: false, error: 'User ID is required.' });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    const loc = findLocation(user, businessId);
    if (!loc) {
      return res.status(404).json({ success: false, error: 'Location not found.' });
    }

    const state = BackfillState
      ? await BackfillState.findOne({ locationId: loc.locationId }).lean()
      : null;

    let dbPendingCount = 0;
    let doneCount = 0;
    let failedCount = 0;

    if (ReviewJob) {
      [dbPendingCount, doneCount, failedCount] = await Promise.all([
        ReviewJob.countDocuments({
          locationId: loc.locationId,
          status: { $in: ['pending', 'processing'] }
        }),
        ReviewJob.countDocuments({ locationId: loc.locationId, status: 'done' }),
        ReviewJob.countDocuments({ locationId: loc.locationId, status: 'failed' })
      ]);
    }

    // Use queued DB count if active; otherwise fetch live unreplied reviews from Google
    const pendingCount =
      dbPendingCount > 0 ? dbPendingCount : await fetchUnrepliedCountFromGoogle(user, loc);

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

    if (!userId) {
      return res.status(400).json({ success: false, error: 'User ID is required.' });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    const loc = findLocation(user, businessId);
    if (!loc) {
      return res.status(404).json({ success: false, error: 'Location not found.' });
    }

    loc.autoReplyEnabled = Boolean(autoReplyEnabled);
    await user.save();

    res.json({ success: true, autoReplyEnabled: loc.autoReplyEnabled });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
