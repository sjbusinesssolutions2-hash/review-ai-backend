const express = require('express');
const router = express.Router();
const User = require('../models/User');

// In-memory cache: userId -> { expiresAt, payload }
const analyticsCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;
const BATCH_SIZE = 10;

function parseStar(starStr) {
  const map = { FIVE: 5, FOUR: 4, THREE: 3, TWO: 2, ONE: 1 };
  return map[String(starStr || '').toUpperCase()] || Number(starStr) || 0;
}

async function fetchLocationReviews(accessToken, loc) {
  const parentPath = loc.accountLocationPath || loc.locationId;
  const events = [];
  let pageToken = '';

  try {
    do {
      const url = new URL(`https://mybusiness.googleapis.com/v4/${parentPath}/reviews`);
      url.searchParams.set('pageSize', '50');
      if (pageToken) url.searchParams.set('pageToken', pageToken);

      const res = await fetch(url.toString(), {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        }
      });

      if (!res.ok) break;
      const data = await res.json();
      const reviews = data.reviews || [];

      for (const r of reviews) {
        events.push({
          starRating: parseStar(r.starRating),
          createTime: r.createTime || r.updateTime || '',
          replyTime: r.reviewReply ? (r.reviewReply.updateTime || r.updateTime || '') : ''
        });
      }

      pageToken = data.nextPageToken || '';
    } while (pageToken);
  } catch (err) {
    console.warn(`[Analytics] Failed for location ${loc.locationId}:`, err.message);
  }

  return {
    id: loc.locationId,
    name: loc.locationName || 'Business Location',
    reviews: events
  };
}

// GET /api/analytics/franchise?userId=...&refresh=false
router.get('/franchise', async (req, res) => {
  const { userId, refresh } = req.query;
  if (!userId) return res.status(400).json({ error: 'Missing userId' });

  const cached = analyticsCache.get(userId);
  if (cached && refresh !== 'true' && Date.now() < cached.expiresAt) {
    return res.json({ ...cached.payload, cached: true });
  }

  try {
    const user = await User.findById(userId);
    if (!user || !user.accessToken) {
      return res.status(401).json({ error: 'User or access token not found' });
    }

    const locations = user.locations || [];
    const results = [];

    for (let i = 0; i < locations.length; i += BATCH_SIZE) {
      const slice = locations.slice(i, i + BATCH_SIZE);
      const batchData = await Promise.all(
        slice.map((loc) => fetchLocationReviews(user.accessToken, loc))
      );
      results.push(...batchData);
    }

    const payload = {
      success: true,
      totalLocations: results.length,
      syncedAt: new Date().toISOString(),
      locations: results
    };

    analyticsCache.set(userId, {
      expiresAt: Date.now() + CACHE_TTL_MS,
      payload
    });

    return res.json(payload);
  } catch (err) {
    console.error('[API /analytics/franchise] Error:', err.message);
    return res.status(500).json({ error: 'Failed to aggregate franchise analytics' });
  }
});

module.exports = router;
