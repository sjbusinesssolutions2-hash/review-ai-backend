const express = require('express');
const router = express.Router();
const User = require('../models/User');
const { getValidAccessToken } = require('../services/gbpService');

function findLocation(user, businessId) {
  return (user.locations || []).find(
    (l) => l.locationId === businessId || l.accountLocationPath?.includes(businessId)
  );
}

router.get('/status/:businessId', async (req, res) => {
  try {
    const { userId } = req.query;
    const { businessId } = req.params;

    if (!userId || !businessId) {
      return res.status(400).json({ success: false, error: 'Missing required parameters' });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const loc = findLocation(user, businessId);
    if (!loc) {
      return res.status(404).json({ success: false, error: 'Location not found' });
    }

    const parentPath = loc.accountLocationPath || businessId;
    let pendingCount = 0;

    try {
      const accessToken = (await getValidAccessToken(user)) || user.accessToken;
      if (accessToken && parentPath) {
        const response = await fetch(
          `https://mybusiness.googleapis.com/v4/${parentPath}/reviews?pageSize=50`,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json'
            }
          }
        );

        if (response.ok) {
          const data = await response.json();
          const fetchedReviews = data.reviews || [];
          pendingCount = fetchedReviews.filter((r) => !r.reviewReply).length;
        } else {
          const errText = await response.text();
          console.warn('[API /auto-reply/status] Google API error:', response.status, errText);
        }
      }
    } catch (err) {
      console.warn('[API /auto-reply/status] Fetch error:', err.message);
    }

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
        pendingCount,
        etaMinutes: pendingCount > 0 ? Math.ceil(pendingCount / 9) : 0
      }
    });
  } catch (err) {
    console.error('[Auto-Reply Status Error]:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/toggle/:businessId', async (req, res) => {
  try {
    const { userId, autoReplyEnabled } = req.body;
    const { businessId } = req.params;

    if (!userId) {
      return res.status(400).json({ success: false, error: 'User ID is required' });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const loc = findLocation(user, businessId);
    if (!loc) {
      return res.status(404).json({ success: false, error: 'Location not found' });
    }

    loc.autoReplyEnabled = Boolean(autoReplyEnabled);
    await user.save();

    res.json({ success: true, autoReplyEnabled: loc.autoReplyEnabled });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
