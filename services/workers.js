const cron = require('node-cron');
const mongoose = require('mongoose');
const User = require('../models/User');
const AutoPostConfig = require('../models/AutoPostConfig');
const NotificationSettings = require('../models/NotificationSettings');
const { publishPostToGoogle, getValidAccessToken } = require('./gbpService');
const { generate2LineAIReply, generateAutoPostText, generateAiPosterSvg } = require('./geminiAI');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Overlap guards to prevent concurrent runs
let isAutoReplyRunning = false;
let isAutoPostRunning = false;

// Lean Queue & Backfill models defined right inside workers.js
const reviewJobSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    locationId: { type: String, required: true },
    accountLocationPath: { type: String, required: true },
    reviewId: { type: String, required: true },
    reviewName: { type: String, required: true },
    reviewerName: { type: String, default: '' },
    starRating: { type: Number, default: 5 },
    comment: { type: String, default: '' },
    createTime: { type: Date, required: true },
    source: { type: String, enum: ['live', 'backfill'], default: 'backfill' },
    status: {
      type: String,
      enum: ['pending', 'processing', 'done', 'skipped', 'failed'],
      default: 'pending'
    },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: '' },
    processedAt: { type: Date, default: null }
  },
  { timestamps: true }
);

reviewJobSchema.index({ locationId: 1, reviewId: 1 }, { unique: true });
reviewJobSchema.index({ locationId: 1, status: 1, createTime: 1 });
reviewJobSchema.index(
  { processedAt: 1 },
  { expireAfterSeconds: 60 * 60 * 24 * 30, partialFilterExpression: { status: { $in: ['done', 'skipped'] } } }
);

const backfillStateSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    locationId: { type: String, required: true, unique: true },
    accountLocationPath: { type: String, required: true },
    nextPageToken: { type: String, default: null },
    scanCompleted: { type: Boolean, default: false },
    totalScanned: { type: Number, default: 0 },
    totalQueued: { type: Number, default: 0 },
    totalReplied: { type: Number, default: 0 },
    lastScannedAt: { type: Date, default: null },
    lastError: { type: String, default: '' }
  },
  { timestamps: true }
);

const ReviewJob = mongoose.models.ReviewJob || mongoose.model('ReviewJob', reviewJobSchema);
const BackfillState = mongoose.models.BackfillState || mongoose.model('BackfillState', backfillStateSchema);

async function sendCriticalReviewAlert(targetEmail, locationName, reviewerName, starRating, comment, replyText) {
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'onboarding@resend.dev',
        to: [targetEmail],
        subject: `🚨 Critical Review Alert (${starRating} Stars) - ${locationName}`,
        html: `
          <h3>A low rating review was received on Google Maps for ${locationName}.</h3>
          <p><strong>Reviewer:</strong> ${reviewerName}</p>
          <p><strong>Rating:</strong> ${starRating} Stars</p>
          <p><strong>Comment:</strong> ${comment || 'No comment provided'}</p>
          <hr />
          <p><strong>Automated AI Reply Sent:</strong></p>
          <p><em>"${replyText}"</em></p>
        `
      })
    });
    if (!response.ok) throw new Error('Failed to send email via Resend API');
  } catch (error) {
    console.error('[Email Alert Error]:', error.message);
  }
}

function getISTDateString(dateObj) {
  return new Date(dateObj).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function isSameDayIST(d1, d2) {
  return getISTDateString(d1) === getISTDateString(d2);
}

function getCurrentISTMinutes(now) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);

  const hour = Number(parts.find(p => p.type === 'hour')?.value || 0);
  const minute = Number(parts.find(p => p.type === 'minute')?.value || 0);
  return { hour, minute, totalMinutes: hour * 60 + minute };
}

function starRatingToNumber(rating) {
  if (typeof rating === 'number') return rating;
  const map = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
  return map[rating] || 5;
}

async function fetchReviewsPage(accessToken, accountLocationPath, pageToken = null) {
  const params = new URLSearchParams({ pageSize: '50' });
  if (pageToken) params.set('pageToken', pageToken);

  const url = `https://mybusiness.googleapis.com/v4/${accountLocationPath}/reviews?${params.toString()}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    }
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`List reviews failed (${res.status}): ${errText}`);
  }

  return res.json();
}

async function postReplyToGoogle(accessToken, reviewName, commentText) {
  const endpoint = `https://mybusiness.googleapis.com/v4/${reviewName}/reply`;
  const res = await fetch(endpoint, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ comment: commentText })
  });

  if (res.ok) {
    return { ok: true, status: res.status };
  }

  const errText = await res.text();
  return { ok: false, status: res.status, error: errText };
}

// Pages through reviews in 50-item chunks and indexes ALL unreplied reviews for visibility & queue readiness
async function scanLocationReviewsChunk(user, loc, state) {
  const accessToken = await getValidAccessToken(user);
  if (!accessToken) return;

  const data = await fetchReviewsPage(accessToken, loc.accountLocationPath, state.nextPageToken);
  const reviews = data.reviews || [];
  const subscribedAt = loc.subscribedAt ? new Date(loc.subscribedAt) : new Date(0);
  const isPro = loc.subscriptionStatus === 'pro';

  for (const r of reviews) {
    const reviewId = r.reviewId || (r.name ? r.name.split('/').pop() : '');
    const reviewName = r.name || `${loc.accountLocationPath}/reviews/${reviewId}`;
    if (!reviewId || !reviewName) continue;

    // If review already has a reply on Google, mark any local pending job as done and skip
    if (r.reviewReply && r.reviewReply.comment) {
      await ReviewJob.updateOne(
        { locationId: loc.locationId, reviewId, status: 'pending' },
        { $set: { status: 'done', processedAt: new Date() } }
      );
      continue;
    }

    const createTime = r.createTime ? new Date(r.createTime) : new Date();
    const isUpcomingPro = isPro && createTime >= subscribedAt;

    const upsertRes = await ReviewJob.updateOne(
      { locationId: loc.locationId, reviewId },
      {
        $setOnInsert: {
          userId: user._id,
          locationId: loc.locationId,
          accountLocationPath: loc.accountLocationPath,
          reviewId,
          reviewName,
          reviewerName: r.reviewer?.displayName || 'Customer',
          starRating: starRatingToNumber(r.starRating),
          comment: (r.comment || '').slice(0, 1000),
          createTime,
          source: isUpcomingPro ? 'live' : 'backfill',
          status: 'pending'
        }
      },
      { upsert: true }
    );

    if (upsertRes.upsertedCount > 0) {
      state.totalQueued += 1;
    }
  }

  state.totalScanned += reviews.length;
  state.nextPageToken = data.nextPageToken || null;
  state.scanCompleted = !data.nextPageToken;
  state.lastScannedAt = new Date();
  state.lastError = '';
  await state.save();
}

// Atomically deducts 1 credit from a location only when credits remain
async function consumeOneCredit(userId, locationId) {
  const updated = await User.findOneAndUpdate(
    {
      _id: userId,
      'locations.locationId': locationId,
      'locations.replyCredits': { $gt: 0 }
    },
    { $inc: { 'locations.$.replyCredits': -1 } },
    { new: true }
  );
  return Boolean(updated);
}

// Processes up to `maxPerTick` oldest-first jobs when location has Pro (upcoming) or replyCredits > 0
async function processLocationQueue(user, loc, settings, maxPerTick = 8) {
  if (loc.autoReplyEnabled === false) return;

  const isPro = loc.subscriptionStatus === 'pro';
  const hasCredits = (loc.replyCredits || 0) > 0;
  if (!isPro && !hasCredits) return;

  const subscribedAt = loc.subscribedAt ? new Date(loc.subscribedAt) : new Date(0);
  const accessToken = await getValidAccessToken(user);
  if (!accessToken) return;

  const supportEmail = settings?.supportEmail || '';
  const supportPhone = settings?.supportPhone || '';
  const isCriticalEmailEnabled = settings?.criticalAlerts?.email !== false;

  for (let i = 0; i < maxPerTick; i++) {
    // If Pro with 0 credits, only pick upcoming reviews (createTime >= subscribedAt)
    const filter = isPro && (loc.replyCredits || 0) <= 0
      ? { locationId: loc.locationId, status: 'pending', createTime: { $gte: subscribedAt } }
      : { locationId: loc.locationId, status: 'pending' };

    const job = await ReviewJob.findOneAndUpdate(
      filter,
      { $set: { status: 'processing' }, $inc: { attempts: 1 } },
      { sort: { createTime: 1 }, new: true }
    );

    if (!job) break;

    const isUpcomingPro = isPro && new Date(job.createTime) >= subscribedAt;
    const needsCredit = !isUpcomingPro;

    if (needsCredit) {
      const hasCredit = await consumeOneCredit(user._id, loc.locationId);
      if (!hasCredit) {
        await ReviewJob.updateOne({ _id: job._id }, { $set: { status: 'pending' } });
        break;
      }
      loc.replyCredits = Math.max(0, (loc.replyCredits || 1) - 1);
    }

    const businessName = loc.locationName || 'Business';
    const replyText = await generate2LineAIReply(
      businessName,
      job.reviewerName,
      job.starRating,
      job.comment,
      supportEmail,
      supportPhone
    );

    if (!replyText) {
      if (needsCredit) {
        await User.updateOne(
          { _id: user._id, 'locations.locationId': loc.locationId },
          { $inc: { 'locations.$.replyCredits': 1 } }
        );
      }
      await ReviewJob.updateOne(
        { _id: job._id },
        { $set: { status: 'pending', lastError: 'AI reply generation returned empty' } }
      );
      continue;
    }

    const pub = await postReplyToGoogle(accessToken, job.reviewName, replyText);
    if (pub.ok) {
      await ReviewJob.updateOne(
        { _id: job._id },
        { $set: { status: 'done', processedAt: new Date(), lastError: '' } }
      );
      await BackfillState.updateOne(
        { locationId: loc.locationId },
        { $inc: { totalReplied: 1 } }
      );

      if (job.starRating <= 3 && isCriticalEmailEnabled && user.email) {
        await sendCriticalReviewAlert(
          user.email,
          businessName,
          job.reviewerName,
          job.starRating,
          job.comment,
          replyText
        );
      }
    } else {
      if (needsCredit) {
        await User.updateOne(
          { _id: user._id, 'locations.locationId': loc.locationId },
          { $inc: { 'locations.$.replyCredits': 1 } }
        );
      }
      const nextStatus = pub.status === 429 ? 'pending' : (job.attempts >= 3 ? 'failed' : 'pending');
      await ReviewJob.updateOne(
        { _id: job._id },
        { $set: { status: nextStatus, lastError: `HTTP ${pub.status}: ${pub.error.slice(0, 200)}` } }
      );

      if (pub.status === 429) {
        await sleep(60000);
        break;
      }
    }

    // ~9 replies/min per location (safely under Google's 10 edits/min per profile limit)
    await sleep(6600);
  }
}

// 1. Unified Review-Reply & Backfill Queue Worker (Every 1 min)
cron.schedule('* * * * *', async () => {
  if (isAutoReplyRunning) return;
  isAutoReplyRunning = true;

  try {
    // Scan all connected users (including Free users with 0 credits so pending counts stay accurate)
    const users = await User.find(
      { 'locations.0': { $exists: true } },
      { _id: 1 }
    )
      .limit(50)
      .lean();

    for (const leanUser of users) {
      const userDoc = await User.findById(leanUser._id);
      if (!userDoc || (!userDoc.accessToken && !userDoc.refreshToken)) continue;

      const settings = await NotificationSettings.findOne({ userId: userDoc._id });

      for (const loc of userDoc.locations || []) {
        if (!loc.accountLocationPath || !loc.locationId) continue;

        let state = await BackfillState.findOne({ locationId: loc.locationId });
        if (!state) {
          state = await BackfillState.create({
            userId: userDoc._id,
            locationId: loc.locationId,
            accountLocationPath: loc.accountLocationPath
          });
        }

        // Re-check page 1 periodically (every 5 mins) after initial full scan to catch brand-new reviews
        const fiveMinsAgo = Date.now() - 5 * 60 * 1000;
        const needsFreshTopScan =
          state.scanCompleted &&
          (!state.lastScannedAt || new Date(state.lastScannedAt).getTime() < fiveMinsAgo);

        if (!state.scanCompleted || needsFreshTopScan) {
          try {
            if (needsFreshTopScan) state.nextPageToken = null;
            await scanLocationReviewsChunk(userDoc, loc, state);
          } catch (scanErr) {
            console.error(`[ReviewQueue] Scan error for ${loc.locationId}:`, scanErr.message);
          }
        }

        // Replies only execute if location has Pro (upcoming) or replyCredits > 0
        await processLocationQueue(userDoc, loc, settings, 8);
      }
    }
  } catch (err) {
    console.error('[Auto-Reply Worker Error]:', err.message);
  } finally {
    isAutoReplyRunning = false;
  }
});

// 2. Auto-Post Worker (Every 15 mins: :00, :15, :30, :45)
cron.schedule('*/15 * * * *', async () => {
  if (isAutoPostRunning) return;
  isAutoPostRunning = true;

  const now = new Date();
  const { hour: currentHour, minute: currentMinute, totalMinutes: currentTotalMinutes } = getCurrentISTMinutes(now);
  const formattedIST = `${String(currentHour).padStart(2, '0')}:${String(currentMinute).padStart(2, '0')} IST`;
  console.log(`[Auto-Post Worker] Checking active configurations at ${formattedIST}...`);

  try {
    const activeConfigs = await AutoPostConfig.find({ enabled: true });
    if (!activeConfigs.length) return;

    for (const config of activeConfigs) {
      const [prefHour, prefMinute] = (config.preferredTime || '10:00').split(':').map(Number);
      if (Number.isNaN(prefHour) || Number.isNaN(prefMinute)) continue;

      const prefTotalMinutes = prefHour * 60 + prefMinute;
      if (currentTotalMinutes < prefTotalMinutes) continue;

      const user = await User.findById(config.userId);
      if (!user || (!user.accessToken && !user.refreshToken)) continue;

      const targetLocation = (user.locations || []).find(
        l => l.locationId === config.businessId || l.accountLocationPath?.includes(config.businessId)
      );

      if (!targetLocation || !targetLocation.accountLocationPath) continue;

      let shouldPublish = false;
      if (!config.lastPostedAt) {
        shouldPublish = true;
      } else {
        const lastPosted = new Date(config.lastPostedAt);
        const diffInDays = (now - lastPosted) / (1000 * 60 * 60 * 24);

        if (config.frequency === 'daily' && !isSameDayIST(now, lastPosted)) {
          shouldPublish = true;
        } else if (config.frequency === 'weekly' && !isSameDayIST(now, lastPosted) && diffInDays >= 6.5) {
          shouldPublish = true;
        } else if (config.frequency === 'biweekly' && !isSameDayIST(now, lastPosted) && diffInDays >= 13.5) {
          shouldPublish = true;
        }
      }

      if (shouldPublish) {
        const businessName = targetLocation.locationName || 'Our Business';
        const businessCategory = targetLocation.category || 'Local Business';
        console.log(`[Auto-Post] Processing scheduled post for "${businessName}" (Scheduled: ${config.preferredTime}, Triggered: ${formattedIST})`);

        try {
          const postText = await generateAutoPostText(businessName, businessCategory, config.topics, config.enableFestivals, config.enableReviewSpotlights);
          const svgContent = await generateAiPosterSvg(businessName, businessCategory, config.topics, config.enableFestivals);

          if (!svgContent) continue;

          const newHistoryEntry = { postText, svgContent, publishedAt: now, status: 'PENDING' };
          config.history.push(newHistoryEntry);
          await config.save();
          const savedHistoryItem = config.history[config.history.length - 1];

          const baseUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || '';
          const publicPngUrl = baseUrl ? `${baseUrl}/api/auto-posts/banner/${savedHistoryItem._id}.png` : '';

          const publishResult = await publishPostToGoogle(user, targetLocation.accountLocationPath, postText, publicPngUrl);

          if (publishResult.success) {
            savedHistoryItem.status = 'LIVE';
            savedHistoryItem.imageUrl = publicPngUrl;
            savedHistoryItem.googlePostId = publishResult.googlePostId || null;
            config.lastPostedAt = now;
            await config.save();
            console.log(`[Auto-Post Success] Successfully published post for business: ${businessName}`);
          } else {
            savedHistoryItem.status = 'FAILED';
            savedHistoryItem.errorDetails = publishResult.error;
            await config.save();
            console.error(`[Auto-Post Failed] Failed for business: ${businessName} -`, publishResult.error);
          }
        } catch (postError) {
          console.error(`[Auto-Post Error] Processing error for business ${businessName}:`, postError.message);
        }

        await sleep(3000);
      }
    }
  } catch (err) {
    console.error('[Auto-Post Worker Error]:', err.message);
  } finally {
    isAutoPostRunning = false;
  }
});

module.exports = {
  scanLocationReviewsChunk
};
