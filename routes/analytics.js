const express = require('express');
const router = express.Router();
const User = require('../models/User');

// In-memory cache: userId -> { expiresAt, payload }
const analyticsCache = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000;
const BATCH_SIZE = 10;
const BATCH_DELAY_MS = 150;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseStar(starStr) {
  const map = { FIVE: 5, FOUR: 4, THREE: 3, TWO: 2, ONE: 1 };
  return map[String(starStr || '').toUpperCase()] || Number(starStr) || 0;
}

async function refreshGoogleAccessToken(user) {
  if (!user.refreshToken || !process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return null;
  }
  try {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        refresh_token: user.refreshToken,
        grant_type: 'refresh_token'
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.access_token) {
      user.accessToken = data.access_token;
      await user.save();
      return data.access_token;
    }
  } catch (err) {
    console.warn('[Analytics] Token refresh failed:', err.message);
  }
  return null;
}

async function fetchLocationReviews(tokenRef, loc) {
  const parentPath = loc.accountLocationPath || loc.locationId;
  const events = [];
  let pageToken = '';

  try {
    do {
      const url = new URL(`https://mybusiness.googleapis.com/v4/${parentPath}/reviews`);
      url.searchParams.set('pageSize', '50');
      if (pageToken) url.searchParams.set('pageToken', pageToken);

      let res = await fetch(url.toString(), {
        headers: {
          Authorization: `Bearer ${tokenRef.token}`,
          'Content-Type': 'application/json'
        }
      });

      if (res.status === 401 && !tokenRef.refreshed) {
        tokenRef.refreshed = true;
        const fresh = await refreshGoogleAccessToken(tokenRef.user);
        if (fresh) {
          tokenRef.token = fresh;
          res = await fetch(url.toString(), {
            headers: {
              Authorization: `Bearer ${tokenRef.token}`,
              'Content-Type': 'application/json'
            }
          });
        }
      }

      if (!res.ok) break;
      const data = await res.json();
      const reviews = data.reviews || [];

      for (const r of reviews) {
        events.push({
          starRating: parseStar(r.starRating),
          createTime: r.createTime || r.updateTime || '',
          // Strict reply timestamp only (avoids miscounting old replies as current-period replies)
          replyTime: r.reviewReply && r.reviewReply.updateTime ? r.reviewReply.updateTime : ''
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
    const tokenRef = { token: user.accessToken, refreshed: false, user };
    const results = [];

    for (let i = 0; i < locations.length; i += BATCH_SIZE) {
      const slice = locations.slice(i, i + BATCH_SIZE);
      const settled = await Promise.allSettled(
        slice.map((loc) => fetchLocationReviews(tokenRef, loc))
      );

      settled.forEach((item, idx) => {
        if (item.status === 'fulfilled') {
          results.push(item.value);
        } else {
          results.push({
            id: slice[idx].locationId,
            name: slice[idx].locationName || 'Business Location',
            reviews: []
          });
        }
      });

      if (i + BATCH_SIZE < locations.length) {
        await sleep(BATCH_DELAY_MS);
      }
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
