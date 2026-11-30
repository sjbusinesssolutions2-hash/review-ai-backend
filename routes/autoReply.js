const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../models/User');
const { getValidAccessToken } = require('../services/gbpService');

function getReviewJobModel() {
  return mongoose.models.ReviewJob || null;
}

function getBackfillStateModel() {
  return mongoose.models.BackfillState || null;
}

function findLocation(user, businessId) {
  return (user.locations || []).find(
    (l) =>
      l.locationId === businessId ||
      l.accountLocationPath?.includes(businessId) ||
      l.locationId?.includes(businessId)
  );
}

async function resolveToken(user) {
  try {
    const refreshed = await getValidAccessToken(user);
    if (refreshed) return refreshed;
  } catch (_) {}
  return user.accessToken || null;
}

async function countLiveUnrepliedReviews(user, loc, businessId) {
  const parentPath = loc.accountLocationPath || businessId;
  const accessToken = await resolveToken(user);
  if (!accessToken || !parentPath) return 0;

  const isProOnly = loc.subscriptionStatus === 'pro' && (loc.replyCredits || 0) <= 0;
  const subscribedAt = loc.subscribedAt ? new Date(loc.subscribedAt) : new Date(0);

  let totalUnreplied = 0;
  let pageToken = null;
  let pagesFetched = 0;
  const MAX_SYNC_PAGES = 10; // Caps at 500 reviews per request to prevent HTTP timeouts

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
    const fetchedReviews = data.reviews || [];

    for (const r of fetchedReviews) {
      const hasReply = Boolean(r.reviewReply && r.reviewReply.comment);
      if (hasReply) continue;

      if (isProOnly) {
        const createTime = r.createTime ? new Date(r.createTime) : new Date(0);
        if (createTime < subscribedAt) continue;
      }

      totalUnreplied++;
    }

    // For Pro-only locations, only upcoming reviews matter—no need to paginate historical pages
    if (isProOnly) break;

    pageToken = data.nextPageToken || null;
    pagesFetched++;
  } while (pageToken && pagesFetched < MAX_SYNC_PAGES);

  return totalUnreplied;
}

// GET /api/auto-reply/status/:businessId?userId=...
router.get('/status/:businessId', async (req, res) => {
  const { userId } = req.query;
  const { businessId } = req.params;

  if (!userId || !businessId) {
    return res.status(400).json({ success: false, error: 'Missing required parameters' });
  }

  try {
    const user = await User.findById(userId);
    if (!user || (!user.accessToken && !user.refreshToken)) {
      return res.status(401).json({ success: false, error: 'User or access token not found' });
    }

    const targetLocation = findLocation(user, businessId);
    if (!targetLocation) {
      return res.status(404).json({ success: false, error: 'Location not found' });
    }

    const ReviewJob = getReviewJobModel();
    const BackfillState = getBackfillStateModel();

    const state = BackfillState
      ? await BackfillState.findOne({ locationId: targetLocation.locationId }).lean()
      : null;

    let doneCount = 0;
    if (ReviewJob) {
      doneCount = await ReviewJob.countDocuments({
        locationId: targetLocation.locationId,
        status: 'done'
      });
    }

    // Always count actual unreplied reviews from Google so deleted replies update accurately
    const pendingCount = await countLiveUnrepliedReviews(
      user,
      targetLocation,
      businessId
    );

    return res.json({
      success: true,
      location: {
        locationId: targetLocation.locationId,
        locationName: targetLocation.locationName || '',
        subscriptionStatus: targetLocation.subscriptionStatus || 'free',
        subscribedAt: targetLocation.subscribedAt || null,
        replyCredits: targetLocation.replyCredits || 0,
        autoReplyEnabled: targetLocation.autoReplyEnabled !== false
      },
      progress: {
        scanCompleted: Boolean(state?.scanCompleted),
        totalScanned: state?.totalScanned || 0,
        totalQueued: state?.totalQueued || pendingCount,
        totalReplied: state?.totalReplied || doneCount,
        pendingCount,
        etaMinutes: pendingCount > 0 ? Math.ceil(pendingCount / 9) : 0
      }
    });
  } catch (err) {
    console.error('[API /auto-reply/status] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/auto-reply/toggle/:businessId
router.post('/toggle/:businessId', async (req, res) => {
  const { userId, autoReplyEnabled } = req.body;
  const { businessId } = req.params;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  try {
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const targetLocation = findLocation(user, businessId);
    if (!targetLocation) {
      return res.status(404).json({ success: false, error: 'Location not found' });
    }

    targetLocation.autoReplyEnabled = Boolean(autoReplyEnabled);
    await user.save();

    return res.json({ success: true, autoReplyEnabled: targetLocation.autoReplyEnabled });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
