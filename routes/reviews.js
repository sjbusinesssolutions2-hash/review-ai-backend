const express = require('express');
const router = express.Router();
const User = require('../models/User');
const Review = require('../models/Review');
const NotificationSettings = require('../models/NotificationSettings');
const { generate2LineAIReply } = require('../services/geminiAI');
const { syncLocationReviewsToDb } = require('../services/reviewSyncService');

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveScopedLocationIds(user, businessId) {
  const locs = Array.isArray(user.locations) ? user.locations : [];
  if (businessId && businessId !== 'all') {
    const match = locs.find(
      (l) => l.locationId === businessId || String(l._id) === businessId
    );
    return match ? [match.locationId] : [businessId];
  }
  return locs.map((l) => l.locationId).filter(Boolean);
}

// GET /api/reviews/list
// Server-side paginated, sorted, and filtered review feed for large datasets (1,00,000+ reviews)
router.get('/list', async (req, res) => {
  const {
    userId,
    businessId = 'all',
    page = '1',
    limit = '25',
    replyStatus = 'all', // 'all' | 'unreplied' | 'replied'
    rating = 'all',      // 'all' | '5' | '4' | '3' | '2' | '1' | 'low'
    search = '',
    sort = 'newest',     // 'newest' | 'oldest' | 'rating_asc' | 'rating_desc'
    sync = 'false'
  } = req.query;

  if (!userId) {
    return res.status(400).json({ error: 'Missing required userId' });
  }

  try {
    const user = await User.findById(userId).select('accessToken locations savedDrafts').lean();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const scopedLocationIds = resolveScopedLocationIds(user, businessId);
    if (scopedLocationIds.length === 0) {
      return res.json({
        reviews: [],
        totalCount: 0,
        totalPages: 1,
        currentPage: 1,
        limit: 25,
        counts: { all: 0, needsYou: 0, replied: 0 }
      });
    }

    if (sync === 'true' && user.accessToken) {
      const fullUser = await User.findById(userId);
      for (const locId of scopedLocationIds) {
        const locObj = (fullUser.locations || []).find((l) => l.locationId === locId);
        if (locObj) {
          await syncLocationReviewsToDb(fullUser, locObj, { maxPages: 10, forceFull: false });
        }
      }
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(10, parseInt(limit, 10) || 25));

    const baseFilter = { locationId: { $in: scopedLocationIds } };
    const queryFilter = { ...baseFilter };

    if (replyStatus === 'unreplied') {
      queryFilter.hasReply = false;
    } else if (replyStatus === 'replied') {
      queryFilter.hasReply = true;
    }

    if (rating === 'low') {
      queryFilter.starRating = { $lte: 3 };
    } else if (['1', '2', '3', '4', '5'].includes(String(rating))) {
      queryFilter.starRating = Number(rating);
    }

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const safe = new RegExp(escapeRegex(trimmedSearch), 'i');
      queryFilter.$or = [{ reviewerName: safe }, { comment: safe }];
    }

    let sortSpec = { updateTime: -1, _id: -1 };
    if (sort === 'oldest') sortSpec = { updateTime: 1, _id: 1 };
    else if (sort === 'rating_desc') sortSpec = { starRating: -1, updateTime: -1 };
    else if (sort === 'rating_asc') sortSpec = { starRating: 1, updateTime: -1 };

    const [docs, filteredTotal, allCount, needsYouCount, repliedCount] = await Promise.all([
      Review.find(queryFilter)
        .select('reviewId locationId reviewerName starRating comment reply hasReply updateTime')
        .sort(sortSpec)
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      Review.countDocuments(queryFilter),
      Review.countDocuments(baseFilter),
      Review.countDocuments({ ...baseFilter, hasReply: false }),
      Review.countDocuments({ ...baseFilter, hasReply: true })
    ]);

    const draftMap = new Map(
      (user.savedDrafts || []).map((d) => [d.reviewId, d.draftText])
    );

    const locNameMap = new Map(
      (user.locations || []).map((l) => [l.locationId, l.locationName || l.locationId])
    );

    const reviews = docs.map((r) => ({
      reviewId: r.reviewId,
      locationId: r.locationId,
      locationName: locNameMap.get(r.locationId) || r.locationId,
      reviewerName: r.reviewerName || 'Google User',
      starRating: r.starRating,
      comment: r.comment || '',
      reply: r.reply || null,
      updateTime: r.updateTime ? new Date(r.updateTime).toISOString() : '',
      aiDraftReply: !r.reply ? (draftMap.get(r.reviewId) || '') : ''
    }));

    const totalPages = Math.max(1, Math.ceil(filteredTotal / limitNum));

    return res.json({
      reviews,
      totalCount: filteredTotal,
      totalPages,
      currentPage: Math.min(pageNum, totalPages),
      limit: limitNum,
      counts: {
        all: allCount,
        needsYou: needsYouCount,
        replied: repliedCount
      }
    });
  } catch (err) {
    console.error('[API /reviews/list] Error:', err.message);
    return res.status(500).json({ error: 'Server error fetching paginated reviews' });
  }
});

// POST /api/reviews/draft
// Generates an AI draft reply on-demand for a single review (keeps list pagination fast at 1 lakh scale)
router.post('/draft', async (req, res) => {
  const { userId, businessId, reviewId, reviewerName, starRating, comment } = req.body;

  if (!userId || !reviewId) {
    return res.status(400).json({ error: 'Missing userId or reviewId' });
  }

  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const existingDraft = (user.savedDrafts || []).find((d) => d.reviewId === reviewId);
    if (existingDraft && existingDraft.draftText) {
      return res.json({ success: true, draftText: existingDraft.draftText });
    }

    const targetLocation = (user.locations || []).find((l) => l.locationId === businessId);
    const isPro = Boolean(targetLocation && targetLocation.subscriptionStatus === 'pro');
    const freeRepliesCount = targetLocation
      ? (targetLocation.freeRepliesUsed || 0)
      : (user.freeRepliesUsed || 0);

    if (!isPro && freeRepliesCount >= 2) {
      return res.status(402).json({
        success: false,
        error: 'Free AI draft limit reached for this location. Upgrade to Pro for unlimited AI drafts.'
      });
    }

    const settings = await NotificationSettings.findOne({ userId }).lean();
    const draftText = await generate2LineAIReply(
      targetLocation?.locationName || 'Our Business',
      reviewerName || 'Google User',
      Number(starRating) || 5,
      comment || '',
      settings?.supportEmail || '',
      settings?.supportPhone || ''
    );

    if (!draftText) {
      return res.status(500).json({ success: false, error: 'Could not generate AI draft' });
    }

    user.savedDrafts.push({ reviewId, draftText });
    if (!isPro) {
      if (targetLocation) {
        targetLocation.freeRepliesUsed = freeRepliesCount + 1;
      } else {
        user.freeRepliesUsed = freeRepliesCount + 1;
      }
    }
    await user.save();

    return res.json({ success: true, draftText });
  } catch (err) {
    console.error('[API /reviews/draft] Error:', err.message);
    return res.status(500).json({ success: false, error: 'Server error generating draft' });
  }
});

// Existing /all endpoint preserved for backwards compatibility
router.get('/all', async (req, res) => {
  const { userId, businessId } = req.query;

  if (!userId || !businessId) {
    return res.status(400).json({ error: 'Missing required parameters' });
  }

  try {
    const user = await User.findById(userId);
    if (!user || !user.accessToken) {
      return res.status(401).json({ error: 'User or access token not found' });
    }

    const settings = await NotificationSettings.findOne({ userId });
    const supportEmail = settings?.supportEmail || '';
    const supportPhone = settings?.supportPhone || '';

    const targetLocation = (user.locations || []).find((l) => l.locationId === businessId);
    const targetBusinessName = targetLocation ? targetLocation.locationName : 'Our Business';
    const parentPath = targetLocation && targetLocation.accountLocationPath ? targetLocation.accountLocationPath : businessId;
    const isPro = targetLocation && targetLocation.subscriptionStatus === 'pro';

    let rawReviews = [];

    try {
      const response = await fetch(`https://mybusiness.googleapis.com/v4/${parentPath}/reviews`, {
        headers: {
          Authorization: `Bearer ${user.accessToken}`,
          'Content-Type': 'application/json'
        }
      });

      if (response.ok) {
        const data = await response.json();
        const fetchedReviews = data.reviews || [];

        rawReviews = fetchedReviews.map((r) => ({
          reviewId: r.reviewId,
          reviewerName: r.reviewer && r.reviewer.displayName ? r.reviewer.displayName : 'Google User',
          starRating:
            r.starRating === 'FIVE'
              ? 5
              : r.starRating === 'FOUR'
                ? 4
                : r.starRating === 'THREE'
                  ? 3
                  : r.starRating === 'TWO'
                    ? 2
                    : 1,
          comment: r.comment || '',
          reply: r.reviewReply ? r.reviewReply.comment : null,
          updateTime: r.updateTime || ''
        }));

        if (rawReviews.length > 0) {
          const ops = rawReviews.map((item) => ({
            updateOne: {
              filter: { locationId: businessId, reviewId: item.reviewId },
              update: {
                $set: {
                  userId: user._id,
                  locationId: businessId,
                  reviewId: item.reviewId,
                  reviewerName: item.reviewerName,
                  starRating: item.starRating,
                  comment: item.comment,
                  reply: item.reply,
                  hasReply: Boolean(item.reply),
                  updateTime: item.updateTime ? new Date(item.updateTime) : new Date()
                }
              },
              upsert: true
            }
          }));
          await Review.bulkWrite(ops, { ordered: false });
        }
      }
    } catch (err) {
      console.warn('[API /reviews/all] Reviews Google API fetch error:', err.message);
    }

    let userModified = false;
    let freeRepliesCount = targetLocation ? (targetLocation.freeRepliesUsed || 0) : (user.freeRepliesUsed || 0);
    const processedReviews = [];

    for (const item of rawReviews) {
      let aiDraftReply = '';

      if (!item.reply) {
        const existingDraft = user.savedDrafts.find((d) => d.reviewId === item.reviewId);

        if (existingDraft && existingDraft.draftText) {
          aiDraftReply = existingDraft.draftText;
        } else if (isPro || freeRepliesCount < 2) {
          const generated = await generate2LineAIReply(
            targetBusinessName,
            item.reviewerName,
            item.starRating,
            item.comment,
            supportEmail,
            supportPhone
          );

          if (generated) {
            aiDraftReply = generated;
            user.savedDrafts.push({
              reviewId: item.reviewId,
              draftText: aiDraftReply
            });
            userModified = true;

            if (!isPro) {
              freeRepliesCount++;
              if (targetLocation) {
                targetLocation.freeRepliesUsed = freeRepliesCount;
              } else {
                user.freeRepliesUsed = freeRepliesCount;
              }
            }
          }
        }
      }

      processedReviews.push({
        ...item,
        aiDraftReply
      });
    }

    if (userModified) {
      await user.save();
    }

    const needsReplyCount = processedReviews.filter((r) => !r.reply).length;
    const repliedCount = processedReviews.filter((r) => r.reply).length;

    res.json({
      reviews: processedReviews,
      counts: {
        needsYou: needsReplyCount,
        all: processedReviews.length,
        replied: repliedCount
      },
      isPro,
      freeRepliesUsed: freeRepliesCount
    });
  } catch (err) {
    console.error('[API /reviews/all] CRITICAL ERROR:', err.message);
    res.status(500).json({ error: 'Server error fetching reviews' });
  }
});

router.post('/dismiss', async (req, res) => {
  const { userId, reviewId } = req.body;
  if (!userId || !reviewId) return res.status(400).json({ error: 'Missing parameters' });

  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    user.savedDrafts = user.savedDrafts.filter((d) => d.reviewId !== reviewId);
    await user.save();

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Server error dismissing task' });
  }
});

router.post('/reply', async (req, res) => {
  const { userId, businessId, reviewId, replyText } = req.body;

  if (!userId || !businessId || !reviewId || !replyText || replyText.trim() === '') {
    return res.status(400).json({ error: 'Missing required parameters or empty reply text' });
  }

  try {
    const user = await User.findById(userId);
    if (!user || !user.accessToken) {
      return res.status(401).json({ error: 'Unauthorized user access' });
    }

    const targetLocation = (user.locations || []).find((l) => l.locationId === businessId);
    const parentPath = targetLocation && targetLocation.accountLocationPath ? targetLocation.accountLocationPath : businessId;

    const googleRes = await fetch(`https://mybusiness.googleapis.com/v4/${parentPath}/reviews/${reviewId}/reply`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ comment: replyText })
    });

    if (googleRes.ok) {
      const responseData = await googleRes.json();
      user.savedDrafts = user.savedDrafts.filter((d) => d.reviewId !== reviewId);
      await user.save();

      await Review.updateOne(
        { locationId: businessId, reviewId },
        {
          $set: {
            reply: replyText,
            hasReply: true,
            updateTime: new Date()
          }
        }
      );

      return res.json({ success: true, reply: responseData });
    } else {
      return res.status(googleRes.status).json({ error: 'Failed to post reply to Google Business Profile' });
    }
  } catch (err) {
    console.error('Error posting review reply:', err.message);
    res.status(500).json({ error: 'Server error updating review reply' });
  }
});

module.exports = router;
