const express = require('express');
const router = express.Router();
const User = require('../models/User');

router.get('/status/:businessId', async (req, res) => {
  const { userId } = req.query;
  const { businessId } = req.params;

  if (!userId || !businessId) {
    return res.status(400).json({ error: 'Missing required parameters' });
  }

  try {
    const user = await User.findById(userId);
    if (!user || !user.accessToken) {
      return res.status(401).json({ error: 'User or access token not found' });
    }

    const targetLocation = (user.locations || []).find(l => l.locationId === businessId);
    if (!targetLocation) {
      return res.status(404).json({ error: 'Location not found' });
    }

    const parentPath = targetLocation.accountLocationPath || businessId;
    let needsReplyCount = 0;

    try {
      const response = await fetch(`https://mybusiness.googleapis.com/v4/${parentPath}/reviews`, {
        headers: {
          'Authorization': `Bearer ${user.accessToken}`,
          'Content-Type': 'application/json'
        }
      });

      if (response.ok) {
        const data = await response.json();
        const fetchedReviews = data.reviews || [];
        needsReplyCount = fetchedReviews.filter(r => !(r.reviewReply ? r.reviewReply.comment : null)).length;
      }
    } catch (err) {
      console.warn('[API /auto-reply/status] Reviews Google API fetch error:', err.message);
    }

    res.json({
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
        pendingCount: needsReplyCount,
        etaMinutes: needsReplyCount > 0 ? Math.ceil(needsReplyCount / 9) : 0
      }
    });
  } catch (err) {
    console.error('[API /auto-reply/status] CRITICAL ERROR:', err.message);
    res.status(500).json({ error: 'Server error fetching auto-reply status' });
  }
});

router.post('/toggle/:businessId', async (req, res) => {
  const { userId, autoReplyEnabled } = req.body;
  const { businessId } = req.params;

  if (!userId) {
    return res.status(400).json({ error: 'User ID is required' });
  }

  try {
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const targetLocation = (user.locations || []).find(l => l.locationId === businessId);
    if (!targetLocation) {
      return res.status(404).json({ error: 'Location not found' });
    }

    targetLocation.autoReplyEnabled = Boolean(autoReplyEnabled);
    await user.save();

    res.json({ success: true, autoReplyEnabled: targetLocation.autoReplyEnabled });
  } catch (err) {
    res.status(500).json({ error: 'Server error updating auto-reply setting' });
  }
});

module.exports = router;
