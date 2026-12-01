const Review = require('../models/Review');

function mapStarRating(starRating) {
  const map = { FIVE: 5, FOUR: 4, THREE: 3, TWO: 2, ONE: 1 };
  if (typeof starRating === 'number') return starRating;
  return map[String(starRating || '').toUpperCase()] || 5;
}

function parseDateSafe(val) {
  if (!val) return new Date();
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

/**
 * Syncs reviews from Google Business Profile v4 API into the lean Review collection.
 * Supports multi-page fetching (pageSize=50, nextPageToken) up to maxPages per sync call.
 */
async function syncLocationReviewsToDb(user, targetLocation, { maxPages = 10, forceFull = false } = {}) {
  if (!user || !user.accessToken || !targetLocation) {
    return { syncedCount: 0, fetchedPages: 0 };
  }

  const businessId = targetLocation.locationId;
  const parentPath = targetLocation.accountLocationPath || businessId;
  let pageToken = null;
  let fetchedPages = 0;
  let syncedCount = 0;

  const latestExisting = !forceFull
    ? await Review.findOne({ locationId: businessId }).sort({ updateTime: -1 }).select('updateTime').lean()
    : null;
  const latestTimeMs = latestExisting?.updateTime ? new Date(latestExisting.updateTime).getTime() : 0;

  while (fetchedPages < maxPages) {
    const url = new URL(`https://mybusiness.googleapis.com/v4/${parentPath}/reviews`);
    url.searchParams.set('pageSize', '50');
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }

    const response = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        'Content-Type': 'application/json'
      }
    });

    if (!response.ok) {
      break;
    }

    const data = await response.json();
    const batch = Array.isArray(data.reviews) ? data.reviews : [];
    fetchedPages++;

    if (batch.length === 0) {
      break;
    }

    const ops = [];
    let reachedOlderSynced = false;

    for (const r of batch) {
      const reviewId = String(r.reviewId || r.name || '');
      if (!reviewId) continue;

      const rawTime = r.updateTime || r.createTime || '';
      const parsedTime = parseDateSafe(rawTime);

      // Incremental stop: if reviews come in reverse-chronological order and we hit already-synced timestamps
      if (!forceFull && latestTimeMs > 0 && parsedTime.getTime() < latestTimeMs - 60000) {
        reachedOlderSynced = true;
      }

      const replyComment = r.reviewReply && r.reviewReply.comment ? String(r.reviewReply.comment) : null;

      ops.push({
        updateOne: {
          filter: { locationId: businessId, reviewId },
          update: {
            $set: {
              userId: user._id,
              locationId: businessId,
              reviewId,
              reviewerName: r.reviewer && r.reviewer.displayName ? String(r.reviewer.displayName) : 'Google User',
              starRating: mapStarRating(r.starRating),
              comment: r.comment ? String(r.comment) : '',
              reply: replyComment,
              hasReply: Boolean(replyComment),
              updateTime: parsedTime
            }
          },
          upsert: true
        }
      });
    }

    if (ops.length > 0) {
      await Review.bulkWrite(ops, { ordered: false });
      syncedCount += ops.length;
    }

    if (reachedOlderSynced || !data.nextPageToken) {
      break;
    }

    pageToken = data.nextPageToken;
  }

  return {
    syncedCount,
    fetchedPages,
    hasMorePages: Boolean(pageToken)
  };
}

module.exports = {
  syncLocationReviewsToDb,
  mapStarRating
};
