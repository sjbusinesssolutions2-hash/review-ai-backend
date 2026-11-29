const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../models/User');

const ReviewJob = mongoose.models.ReviewJob;

async function countAllUnrepliedReviews(accessToken, parentPath) {
  let totalUnreplied = 0;
  let pageToken = null;

  do {
    const params = new URLSearchParams({ pageSize: '50' });
    if (pageToken) params.set('pageToken', pageToken);

    const response = await fetch(
      `https://mybusiness.googleapis.com/v4/${parentPath}/reviews?${params.toString()}`,
      {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        }
      }
    );

    if (!response.ok) break;

    const data = await response.json();
    const fetchedReviews = data.reviews || [];
    totalUnreplied += fetchedReviews.filter((r) => !r.reviewReply).length;
    pageToken = data.nextPageToken || null;
  } while (pageToken);

  return totalUnreplied;
}

router.get('/status/:businessId', async (req, res) => {
  const { userId } = req.query;
  const { businessId } = req.params;

  if (!userId || !businessId) {
    return res.status(400).json({ success: false, error: 'Missing required parameters' });
  }

  try {
    const user = await User.findById(userId);
    if (!user || !user.accessToken) {
      return res.status(401).json({ success: false, error: 'User or access token not found' });
    }

    const targetLocation = (user.locations || []).find((l) => l.locationId === businessId);
    if (!targetLocation) {
      return res.status(404).json({ success: false, error: 'Location not found' });
    }

    let pendingCount = 0;

    // 1. Instant exact count from MongoDB once background worker has queued the profile
    if (ReviewJob) {
      pendingCount = await ReviewJob.countDocuments({
        locationId: targetLocation.locationId,
        status: { $in: ['pending', 'processing'] }
      });
    }

    // 2. Dynamic paginated count across all pages from Google if queue is not populated yet
    if (pendingCount === 0) {
      const parentPath = targetLocation.accountLocationPath || businessId;
      pendingCount = await countAllUnrepliedReviews(user.accessToken, parentPath);
    }

    return res.json({
      success: true,
      location: {
        locationId: targetLocation.locationId,
        locationName: targetLocation.locationName || '',
        subscriptionStatus: targetLocation.subscriptionStatus || 'free',
        replyCredits: targetLocation.replyCredits || 0,
        autoReplyEnabled: targetLocation.autoReplyEnabled !== false
      },
      progress: {
        pendingCount
      }
    });
  } catch (err) {
    console.error('[API /auto-reply/status] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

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

    const targetLocation = (user.locations || []).find((l) => l.locationId === businessId);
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
