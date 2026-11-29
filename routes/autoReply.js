const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../models/User');

const ReviewJob = mongoose.models.ReviewJob;
const BackfillState = mongoose.models.BackfillState;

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

    const targetLocation = (user.locations || []).find(l => l.locationId === businessId);
    if (!targetLocation) {
      return res.status(404).json({ success: false, error: 'Location not found' });
    }

    const state = BackfillState
      ? await BackfillState.findOne({ locationId: targetLocation.locationId }).lean()
      : null;

    let dbPendingCount = 0;
    let doneCount = 0;

    if (ReviewJob) {
      [dbPendingCount, doneCount] = await Promise.all([
        ReviewJob.countDocuments({
          locationId: targetLocation.locationId,
          status: { $in: ['pending', 'processing'] }
        }),
        ReviewJob.countDocuments({
          locationId: targetLocation.locationId,
          status: 'done'
        })
      ]);
    }

    let pendingCount = dbPendingCount;

    // Fallback to live Google check if ReviewJob hasn't populated yet
    if (pendingCount === 0 && !state?.scanCompleted && user.accessToken) {
      const parentPath = targetLocation.accountLocationPath || businessId;
      const response = await fetch(`https://mybusiness.googleapis.com/v4/${parentPath}/reviews`, {
        headers: {
          'Authorization': `Bearer ${user.accessToken}`,
          'Content-Type': 'application/json'
        }
      });

      if (response.ok) {
        const data = await response.json();
        const fetchedReviews = data.reviews || [];
        pendingCount = fetchedReviews.filter(r => !r.reviewReply).length;
      }
    }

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

    const targetLocation = (user.locations || []).find(l => l.locationId === businessId);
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
