const cron = require('node-cron');
const mongoose = require('mongoose');
const User = require('../models/User');
const AutoPostConfig = require('../models/AutoPostConfig');
const NotificationSettings = require('../models/NotificationSettings');
const { publishPostToGoogle, getValidAccessToken } = require('./gbpService');
const { generate2LineAIReply, generateAutoPostText, generateAiPosterSvg } = require('./geminiAI');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let isAutoReplyRunning = false;
let isAutoPostRunning = false;

const LOCATION_CONCURRENCY = 5;
const BACKFILL_PAGES_PER_TICK = 4;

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
  { expireAfterSeconds: 60 * 60 * 24 * 7, partialFilterExpression: { status: { $in: ['done', 'skipped'] } } }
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

async function resolveAccessToken(user) {
  try {
    const refreshed = await getValidAccessToken(user);
    if (refreshed) return refreshed;
  } catch (err) {
    console.warn('[Token Refresh Fallback]:', err.message);
  }
  return user.accessToken || null;
}

function formatReplyWithSupportContact(replyText, supportEmail, supportPhone) {
  const baseReply = String(replyText || '').trim();
  const email = (supportEmail || '').trim();
  const phone = (supportPhone || '').trim();

  const hasEmail = Boolean(email);
  const hasPhone = Boolean(phone);

  // Scenario 4: Neither email nor phone is configured
  if (!hasEmail && !hasPhone) {
    if (!baseReply) {
      return 'We are sorry to hear about your experience and are working to improve our service.';
    }
    const hasReachOutCue = /reach out|contact|support|team|assist|help|sorry/i.test(baseReply);
    return hasReachOutCue
      ? baseReply
      : `${baseReply} We are sorry for the inconvenience and are looking into this with our team.`;
  }

  const missingEmail = hasEmail && !baseReply.toLowerCase().includes(email.toLowerCase());
  const missingPhone = hasPhone && !baseReply.includes(phone);

  if (!missingEmail && !missingPhone) {
    return baseReply;
  }

  let contactSentence = '';
  if (hasEmail && hasPhone) {
    // Scenario 1: Both email and phone are present -> include both so customer can choose
    const segments = [];
    if (missingEmail) segments.push(`email us at ${email}`);
    if (missingPhone) segments.push(`call or message us at ${phone}`);
    contactSentence = `Please ${segments.join(' or ')} so we can make this right for you.`;
  } else if (hasEmail && !hasPhone) {
    // Scenario 2: Email found, phone not found
    contactSentence = missingEmail
      ? `Please email us at ${email} so our team can assist you directly.`
      : '';
  } else {
    // Scenario 3: Phone found, email not found
    contactSentence = missingPhone
      ? `Please call or message us at ${phone} so our team can assist you directly.`
      : '';
  }

  if (!baseReply) return contactSentence.trim();
  if (!contactSentence) return baseReply;
  return `${baseReply} ${contactSentence}`.trim();
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function sendCriticalReviewAlert(
  targetEmail,
  locationName,
  reviewerName,
  starRating,
  comment,
  replyText,
  supportEmail = '',
  supportPhone = ''
) {
  try {
    const contactLines = [];
    if (supportEmail) contactLines.push(`<p><strong>Support Email:</strong> ${escapeHtml(supportEmail)}</p>`);
    if (supportPhone) contactLines.push(`<p><strong>Support Phone:</strong> ${escapeHtml(supportPhone)}</p>`);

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
          <h3>A low rating review was received on Google Maps for ${escapeHtml(locationName)}.</h3>
          <p><strong>Reviewer:</strong> ${escapeHtml(reviewerName)}</p>
          <p><strong>Rating:</strong> ${escapeHtml(starRating)} Stars</p>
          <p><strong>Comment:</strong> ${escapeHtml(comment || 'No comment provided')}</p>
          ${contactLines.join('')}
          <hr />
          <p><strong>Automated AI Reply Sent:</strong></p>
          <p><em>"${escapeHtml(replyText)}"</em></p>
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

  if (res.ok) return { ok: true, status: res.status };

  const errText = await res.text();
  return { ok: false, status: res.status, error: errText };
}

async function scanLocationReviewsChunk(user, loc, state, { isTopCheck = false, maxPages = BACKFILL_PAGES_PER_TICK } = {}) {
  const accessToken = await resolveAccessToken(user);
  if (!accessToken) {
    state.lastError = 'Missing valid Google access token';
    await state.save();
    return;
  }

  const subscribedAt = loc.subscribedAt ? new Date(loc.subscribedAt) : new Date(0);
  const isPro = loc.subscriptionStatus === 'pro';
  const isProOnly = isPro && (loc.replyCredits || 0) <= 0;
  const effectiveTopCheck = isTopCheck || isProOnly;
  const pagesLimit = effectiveTopCheck ? 1 : Math.max(1, maxPages);

  let pageTokenToUse = effectiveTopCheck ? null : state.nextPageToken;
  let totalNewlyQueued = 0;
  let totalPageReviews = 0;

  for (let p = 0; p < pagesLimit; p++) {
    const data = await fetchReviewsPage(accessToken, loc.accountLocationPath, pageTokenToUse);
    const reviews = data.reviews || [];
    totalPageReviews += reviews.length;

    const bulkOps = [];

    for (const r of reviews) {
      const reviewId = r.reviewId || (r.name ? r.name.split('/').pop() : '');
      const reviewName = r.name || `${loc.accountLocationPath}/reviews/${reviewId}`;
      if (!reviewId || !reviewName) continue;

      const createTime = r.createTime ? new Date(r.createTime) : new Date();
      const isUpcomingPro = isPro && createTime >= subscribedAt;

      if (r.reviewReply && r.reviewReply.comment) {
        bulkOps.push({
          updateOne: {
            filter: { locationId: loc.locationId, reviewId, status: 'pending' },
            update: { $set: { status: 'done', comment: '', processedAt: new Date() } }
          }
        });
        continue;
      }

      if (isProOnly && createTime < subscribedAt) {
        continue;
      }

      const commentText = (r.comment || '').slice(0, 1000);
      const reviewerDisplayName = r.reviewer?.displayName || 'Customer';
      const numericRating = starRatingToNumber(r.starRating);

      // Re-queue if a previously completed reply was deleted on Google
      bulkOps.push({
        updateOne: {
          filter: { locationId: loc.locationId, reviewId, status: 'done' },
          update: {
            $set: {
              status: 'pending',
              comment: commentText,
              reviewerName: reviewerDisplayName,
              starRating: numericRating,
              source: isUpcomingPro ? 'live' : 'backfill',
              processedAt: null,
              lastError: ''
            }
          }
        }
      });

      bulkOps.push({
        updateOne: {
          filter: { locationId: loc.locationId, reviewId },
          update: {
            $setOnInsert: {
              userId: user._id,
              locationId: loc.locationId,
              accountLocationPath: loc.accountLocationPath,
              reviewId,
              reviewName,
              reviewerName: reviewerDisplayName,
              starRating: numericRating,
              comment: commentText,
              createTime,
              source: isUpcomingPro ? 'live' : 'backfill',
              status: 'pending'
            }
          },
          upsert: true
        }
      });
    }

    if (bulkOps.length > 0) {
      const bulkRes = await ReviewJob.bulkWrite(bulkOps, { ordered: false });
      const newlyQueued = bulkRes.upsertedCount || 0;
      totalNewlyQueued += newlyQueued;
      state.totalQueued += newlyQueued;
    }

    state.totalScanned += reviews.length;

    if (isProOnly) {
      state.nextPageToken = null;
      state.scanCompleted = true;
    } else if (!effectiveTopCheck) {
      state.nextPageToken = data.nextPageToken || null;
      state.scanCompleted = !data.nextPageToken;
    }

    if (effectiveTopCheck || !data.nextPageToken) {
      break;
    }

    pageTokenToUse = data.nextPageToken;
  }

  state.lastScannedAt = new Date();
  state.lastError = '';
  await state.save();

  if (totalNewlyQueued > 0) {
    console.log(`[ReviewQueue] Queued ${totalNewlyQueued} new review(s) across ${totalPageReviews} scanned for ${loc.locationName || loc.locationId}`);
  }
}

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

async function processLocationQueue(user, loc, settings, maxPerTick = 8) {
  if (loc.autoReplyEnabled === false) return;

  const isPro = loc.subscriptionStatus === 'pro';
  const hasCredits = (loc.replyCredits || 0) > 0;
  if (!isPro && !hasCredits) return;

  const subscribedAt = loc.subscribedAt ? new Date(loc.subscribedAt) : new Date(0);
  const accessToken = await resolveAccessToken(user);
  if (!accessToken) return;

  const supportEmail = settings?.supportEmail || '';
  const supportPhone = settings?.supportPhone || '';
  const isCriticalEmailEnabled = settings?.criticalAlerts?.email !== false;

  for (let i = 0; i < maxPerTick; i++) {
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
    const rawReplyText = await generate2LineAIReply(
      businessName,
      job.reviewerName,
      job.starRating,
      job.comment,
      supportEmail,
      supportPhone
    );

    if (!rawReplyText) {
      if (needsCredit) {
        await User.updateOne(
          { _id: user._id, 'locations.locationId': loc.locationId },
          { $inc: { 'locations.$.replyCredits': 1 } }
        );
        loc.replyCredits = (loc.replyCredits || 0) + 1;
      }
      await ReviewJob.updateOne(
        { _id: job._id },
        { $set: { status: 'pending', lastError: 'AI reply generation returned empty' } }
      );
      console.warn(`[ReviewQueue] Empty AI reply for ${job.reviewId}`);
      continue;
    }

    const replyText = job.starRating <= 3
      ? formatReplyWithSupportContact(rawReplyText, supportEmail, supportPhone)
      : rawReplyText;

    const pub = await postReplyToGoogle(accessToken, job.reviewName, replyText);
    if (pub.ok) {
      await ReviewJob.updateOne(
        { _id: job._id },
        { $set: { status: 'done', comment: '', processedAt: new Date(), lastError: '' } }
      );
      await BackfillState.updateOne(
        { locationId: loc.locationId },
        { $inc: { totalReplied: 1 } }
      );
      console.log(`[ReviewQueue] Replied to ${job.reviewerName} (${job.reviewId}) for ${businessName}`);

      if (job.starRating <= 3 && isCriticalEmailEnabled && user.email) {
        await sendCriticalReviewAlert(
          user.email,
          businessName,
          job.reviewerName,
          job.starRating,
          job.comment,
          replyText,
          supportEmail,
          supportPhone
        );
      }
    } else {
      if (needsCredit) {
        await User.updateOne(
          { _id: user._id, 'locations.locationId': loc.locationId },
          { $inc: { 'locations.$.replyCredits': 1 } }
        );
        loc.replyCredits = (loc.replyCredits || 0) + 1;
      }
      const nextStatus = pub.status === 429 ? 'pending' : (job.attempts >= 3 ? 'failed' : 'pending');
      await ReviewJob.updateOne(
        { _id: job._id },
        { $set: { status: nextStatus, lastError: `HTTP ${pub.status}: ${pub.error.slice(0, 200)}` } }
      );
      console.warn(`[ReviewQueue] Post reply failed (${pub.status}) for ${job.reviewId}: ${pub.error.slice(0, 120)}`);

      if (pub.status === 429) {
        await sleep(60000);
        break;
      }
    }

    await sleep(6600);
  }
}

// 1. Unified Review-Reply & Backfill Queue Worker (Every 1 min)
cron.schedule('* * * * *', async () => {
  if (isAutoReplyRunning) return;
  isAutoReplyRunning = true;

  try {
    const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000);
    await ReviewJob.updateMany(
      { status: 'processing', updatedAt: { $lt: fiveMinsAgo } },
      { $set: { status: 'pending' } }
    );

    const activeQueueTasks = [];
    const cursor = User.find({ 'locations.0': { $exists: true } }, { _id: 1 }).cursor();

    for await (const leanUser of cursor) {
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

        const isPro = loc.subscriptionStatus === 'pro';
        const hasCredits = (loc.replyCredits || 0) > 0;
        const isProOnly = isPro && !hasCredits;

        const needsFreshTopScan =
          state.scanCompleted &&
          (!state.lastScannedAt || new Date(state.lastScannedAt).getTime() < fiveMinsAgo.getTime());

        if (!state.scanCompleted || needsFreshTopScan) {
          try {
            await scanLocationReviewsChunk(userDoc, loc, state, {
              isTopCheck: needsFreshTopScan || isProOnly,
              maxPages: BACKFILL_PAGES_PER_TICK
            });
          } catch (scanErr) {
            state.lastError = scanErr.message;
            await state.save();
            console.error(`[ReviewQueue] Scan error for ${loc.locationId}:`, scanErr.message);
          }
        }

        if (loc.autoReplyEnabled !== false && (isPro || hasCredits)) {
          activeQueueTasks.push(() => processLocationQueue(userDoc, loc, settings, 8));
        }
      }
    }

    for (let i = 0; i < activeQueueTasks.length; i += LOCATION_CONCURRENCY) {
      const batch = activeQueueTasks.slice(i, i + LOCATION_CONCURRENCY).map((fn) => fn());
      await Promise.allSettled(batch);
    }
  } catch (err) {
    console.error('[Auto-Reply Worker Error]:', err.message);
  } finally {
    isAutoReplyRunning = false;
  }
});

// 2. Auto-Post Worker (Every 15 mins)
cron.schedule('*/15 * * * *', async () => {
  if (isAutoPostRunning) return;
  isAutoPostRunning = true;

  const now = new Date();
  const { hour: currentHour, minute: currentMinute, totalMinutes: currentTotalMinutes } = getCurrentISTMinutes(now);
  const formattedIST = `${String(currentHour).padStart(2, '0')}:${String(currentMinute).padStart(2, '0')} IST`;

  try {
    const activeConfigs = await AutoPostConfig.find({ enabled: true });
    console.log(`[Auto-Post Tick] (${formattedIST}) Active configs: ${activeConfigs.length}`);
    if (!activeConfigs.length) return;

    for (const config of activeConfigs) {
      const [prefHour, prefMinute] = (config.preferredTime || '10:00').split(':').map(Number);
      if (Number.isNaN(prefHour) || Number.isNaN(prefMinute)) {
        console.warn(`[Auto-Post Skip] Invalid preferredTime "${config.preferredTime}" for business ${config.businessId}`);
        continue;
      }

      const prefTotalMinutes = prefHour * 60 + prefMinute;
      if (currentTotalMinutes < prefTotalMinutes) {
        console.log(`[Auto-Post Skip] ${config.businessId}: waiting for ${config.preferredTime} IST (now ${formattedIST})`);
        continue;
      }

      const user = await User.findById(config.userId);
      if (!user || (!user.accessToken && !user.refreshToken)) {
        console.warn(`[Auto-Post Skip] ${config.businessId}: missing user or Google tokens`);
        continue;
      }

      const targetLocation = (user.locations || []).find(
        l => l.locationId === config.businessId || l.accountLocationPath?.includes(config.businessId)
      );

      if (!targetLocation || !targetLocation.accountLocationPath) {
        console.warn(`[Auto-Post Skip] ${config.businessId}: matching location not found`);
        continue;
      }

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

      if (!shouldPublish) {
        console.log(`[Auto-Post Skip] ${targetLocation.locationName || config.businessId}: already posted for ${config.frequency} schedule`);
        continue;
      }

      const businessName = targetLocation.locationName || 'Our Business';
      const businessCategory = targetLocation.category || 'Local Business';
      console.log(`[Auto-Post Publishing] Generating post for ${businessName} (${formattedIST})...`);

      try {
        const postText = await generateAutoPostText(businessName, businessCategory, config.topics, config.enableFestivals, config.enableReviewSpotlights);
        const svgContent = await generateAiPosterSvg(businessName, businessCategory, config.topics, config.enableFestivals);

        if (!svgContent) {
          console.warn(`[Auto-Post Skip] ${businessName}: SVG generation returned empty`);
          continue;
        }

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
          console.log(`[Auto-Post Success] Published LIVE post for ${businessName}`);
        } else {
          savedHistoryItem.status = 'FAILED';
          savedHistoryItem.errorDetails = publishResult.error;
          await config.save();
          console.error(`[Auto-Post Failed] ${businessName}: ${publishResult.error}`);
        }
      } catch (postError) {
        console.error(`[Auto-Post Error] Processing error for business ${businessName}:`, postError.message);
      }

      await sleep(3000);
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
