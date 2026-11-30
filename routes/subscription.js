const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const axios = require('axios');
const mongoose = require('mongoose');
const User = require('../models/User');

const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
const RAZORPAY_PLAN_MONTHLY = process.env.RAZORPAY_PLAN_MONTHLY || '';
const RAZORPAY_PLAN_YEARLY = process.env.RAZORPAY_PLAN_YEARLY || '';

const CREDIT_PACK_AMOUNTS_INR = {
  10: 799,
  25: 1599,
  250: 7999
};

function rzAuthHeader() {
  const token = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');
  return {
    Authorization: `Basic ${token}`,
    'Content-Type': 'application/json'
  };
}

function findLocation(user, locationId) {
  return (user.locations || []).find(
    (l) =>
      l.locationId === locationId ||
      l.accountLocationPath?.includes(locationId) ||
      l.locationId?.includes(locationId)
  );
}

async function applyCreditTopUp(userId, locationId, credits) {
  const addedCredits = Number(credits) || 0;
  if (addedCredits <= 0) {
    return { error: 'Invalid credits amount', status: 400 };
  }

  const user = await User.findById(userId);
  if (!user) return { error: 'User not found', status: 404 };

  const loc = findLocation(user, locationId);
  if (!loc) return { error: 'Location not found', status: 404 };

  loc.replyCredits = (loc.replyCredits || 0) + addedCredits;
  await user.save();

  const BackfillState = mongoose.models.BackfillState;
  if (BackfillState) {
    await BackfillState.updateOne(
      { locationId: loc.locationId },
      { $set: { scanCompleted: false, nextPageToken: null } }
    );
  }

  return {
    status: 200,
    payload: {
      success: true,
      locationId: loc.locationId,
      replyCredits: loc.replyCredits
    }
  };
}

// GET /api/subscription/status?userId=...&locationId=...
router.get('/status', async (req, res) => {
  const { userId, locationId } = req.query;

  if (!userId || !locationId) {
    return res.status(400).json({ success: false, error: 'Missing userId or locationId' });
  }

  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const loc = findLocation(user, locationId);
    if (!loc) return res.status(404).json({ success: false, error: 'Location not found' });

    if (
      loc.subscriptionStatus === 'pro' &&
      loc.cancelAtPeriodEnd &&
      loc.currentPeriodEnd &&
      new Date() > new Date(loc.currentPeriodEnd)
    ) {
      loc.subscriptionStatus = 'cancelled';
      await user.save();
    }

    return res.json({
      success: true,
      location: {
        locationId: loc.locationId,
        locationName: loc.locationName || '',
        subscriptionStatus: loc.subscriptionStatus || 'free',
        billingCycle: loc.billingCycle || 'monthly',
        subscribedAt: loc.subscribedAt || null,
        currentPeriodEnd: loc.currentPeriodEnd || null,
        cancelAtPeriodEnd: Boolean(loc.cancelAtPeriodEnd),
        cancelledAt: loc.cancelledAt || null,
        replyCredits: loc.replyCredits || 0
      }
    });
  } catch (err) {
    console.error('[API /subscription/status] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/subscription/create-subscription
// Creates a recurring Razorpay Subscription for PRO (monthly or yearly)
router.post('/create-subscription', async (req, res) => {
  const { userId, locationId, billingCycle } = req.body;

  if (!userId || !locationId) {
    return res.status(400).json({ success: false, error: 'Missing userId or locationId' });
  }

  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
    return res.status(500).json({ success: false, error: 'Razorpay keys not configured' });
  }

  const cycle = billingCycle === 'yearly' ? 'yearly' : 'monthly';
  const planId = cycle === 'yearly' ? RAZORPAY_PLAN_YEARLY : RAZORPAY_PLAN_MONTHLY;
  const totalCount = cycle === 'yearly' ? 10 : 120;

  if (!planId) {
    return res.status(500).json({
      success: false,
      error: `Missing Razorpay plan ID for ${cycle} billing`
    });
  }

  try {
    const rzRes = await axios.post(
      'https://api.razorpay.com/v1/subscriptions',
      {
        plan_id: planId,
        total_count: totalCount,
        quantity: 1,
        customer_notify: 1,
        notes: {
          userId: String(userId),
          locationId: String(locationId),
          billingCycle: cycle
        }
      },
      { headers: rzAuthHeader() }
    );

    const user = await User.findById(userId);
    if (user) {
      const loc = findLocation(user, locationId);
      if (loc) {
        loc.razorpaySubscriptionId = rzRes.data.id;
        loc.billingCycle = cycle;
        loc.cancelAtPeriodEnd = false;
        await user.save();
      }
    }

    return res.json({
      success: true,
      keyId: RAZORPAY_KEY_ID,
      subscription: rzRes.data
    });
  } catch (err) {
    const msg = err.response?.data?.error?.description || err.message;
    console.error('[API /subscription/create-subscription] Error:', msg);
    return res.status(500).json({ success: false, error: msg });
  }
});

// POST /api/subscription/verify-subscription
// Verifies subscription signature: hmac_sha256(razorpay_payment_id + "|" + razorpay_subscription_id, secret)
router.post('/verify-subscription', async (req, res) => {
  const {
    userId,
    locationId,
    billingCycle,
    razorpay_payment_id,
    razorpay_subscription_id,
    razorpay_signature
  } = req.body;

  if (!userId || !locationId || !razorpay_payment_id || !razorpay_subscription_id || !razorpay_signature) {
    return res.status(400).json({ success: false, error: 'Missing subscription verification fields' });
  }

  if (!RAZORPAY_KEY_SECRET) {
    return res.status(500).json({ success: false, error: 'Razorpay secret not configured' });
  }

  const expectedSignature = crypto
    .createHmac('sha256', RAZORPAY_KEY_SECRET)
    .update(`${razorpay_payment_id}|${razorpay_subscription_id}`)
    .digest('hex');

  if (expectedSignature !== razorpay_signature) {
    return res.status(400).json({ success: false, error: 'Invalid subscription signature' });
  }

  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const loc = findLocation(user, locationId);
    if (!loc) return res.status(404).json({ success: false, error: 'Location not found' });

    let periodEnd = null;
    try {
      const subRes = await axios.get(
        `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(razorpay_subscription_id)}`,
        { headers: rzAuthHeader() }
      );
      if (subRes.data?.current_end) {
        periodEnd = new Date(subRes.data.current_end * 1000);
      }
    } catch (_) {}

    const now = new Date();
    const fallbackDays = billingCycle === 'yearly' ? 365 : 30;
    loc.subscriptionStatus = 'pro';
    loc.subscribedAt = loc.subscribedAt || now;
    loc.currentPeriodEnd = periodEnd || new Date(now.getTime() + fallbackDays * 24 * 60 * 60 * 1000);
    loc.razorpaySubscriptionId = razorpay_subscription_id;
    loc.cancelAtPeriodEnd = false;
    loc.cancelledAt = null;
    await user.save();

    return res.json({
      success: true,
      locationId: loc.locationId,
      subscriptionStatus: loc.subscriptionStatus,
      subscribedAt: loc.subscribedAt,
      currentPeriodEnd: loc.currentPeriodEnd
    });
  } catch (err) {
    console.error('[API /subscription/verify-subscription] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/subscription/create-order
// Creates a one-time Razorpay order in INR for credit packs
router.post('/create-order', async (req, res) => {
  const { userId, locationId, credits } = req.body;
  const packCount = Number(credits);
  const amountInr = CREDIT_PACK_AMOUNTS_INR[packCount] || 0;

  if (!userId || !locationId || !amountInr) {
    return res.status(400).json({ success: false, error: 'Invalid userId, locationId, or credit pack' });
  }

  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
    return res.status(500).json({ success: false, error: 'Razorpay keys not configured' });
  }

  try {
    const shortId = String(locationId).slice(-10).replace(/[^a-zA-Z0-9_-]/g, '');
    const receipt = `sjbs_${shortId}_${Date.now()}`.slice(0, 40);

    const rzRes = await axios.post(
      'https://api.razorpay.com/v1/orders',
      {
        amount: amountInr * 100,
        currency: 'INR',
        receipt,
        notes: {
          userId: String(userId),
          locationId: String(locationId),
          kind: 'credits',
          credits: String(packCount)
        }
      },
      { headers: rzAuthHeader() }
    );

    return res.json({
      success: true,
      keyId: RAZORPAY_KEY_ID,
      order: rzRes.data
    });
  } catch (err) {
    const msg = err.response?.data?.error?.description || err.message;
    console.error('[API /subscription/create-order] Error:', msg);
    return res.status(500).json({ success: false, error: msg });
  }
});

// POST /api/subscription/verify
// Verifies one-time order payment signature for credit packs
router.post('/verify', async (req, res) => {
  const {
    userId,
    locationId,
    credits,
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature
  } = req.body;

  if (!userId || !locationId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ success: false, error: 'Missing payment verification fields' });
  }

  if (!RAZORPAY_KEY_SECRET) {
    return res.status(500).json({ success: false, error: 'Razorpay secret not configured' });
  }

  const expectedSignature = crypto
    .createHmac('sha256', RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  if (expectedSignature !== razorpay_signature) {
    return res.status(400).json({ success: false, error: 'Invalid payment signature' });
  }

  try {
    const result = await applyCreditTopUp(userId, locationId, credits);
    if (result.error) return res.status(result.status).json({ success: false, error: result.error });
    return res.json(result.payload);
  } catch (err) {
    console.error('[API /subscription/verify] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/subscription/cancel
// Cancels at current billing cycle end on Razorpay so benefits continue until period end and renewals stop
router.post('/cancel', async (req, res) => {
  const { userId, locationId } = req.body;

  if (!userId || !locationId) {
    return res.status(400).json({ success: false, error: 'Missing userId or locationId' });
  }

  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const loc = findLocation(user, locationId);
    if (!loc) return res.status(404).json({ success: false, error: 'Location not found' });

    if (loc.razorpaySubscriptionId && RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET) {
      const cancelRes = await axios.post(
        `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(loc.razorpaySubscriptionId)}/cancel`,
        { cancel_at_cycle_end: true },
        { headers: rzAuthHeader() }
      );
      if (cancelRes.data?.current_end) {
        loc.currentPeriodEnd = new Date(cancelRes.data.current_end * 1000);
      }
    }

    loc.cancelAtPeriodEnd = true;
    loc.cancelledAt = new Date();
    await user.save();

    return res.json({
      success: true,
      locationId: loc.locationId,
      subscriptionStatus: loc.subscriptionStatus,
      cancelAtPeriodEnd: loc.cancelAtPeriodEnd,
      cancelledAt: loc.cancelledAt,
      currentPeriodEnd: loc.currentPeriodEnd,
      replyCredits: loc.replyCredits || 0
    });
  } catch (err) {
    const msg = err.response?.data?.error?.description || err.message;
    console.error('[API /subscription/cancel] Error:', msg);
    return res.status(500).json({ success: false, error: msg });
  }
});

module.exports = router;
