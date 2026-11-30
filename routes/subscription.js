const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const axios = require('axios');
const mongoose = require('mongoose');
const User = require('../models/User');

const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';

const PRO_AMOUNTS_INR = {
  monthly: 2499,
  yearly: 23988
};

const CREDIT_PACK_AMOUNTS_INR = {
  10: 799,
  25: 1599,
  250: 7999
};

function findLocation(user, locationId) {
  return (user.locations || []).find(
    (l) =>
      l.locationId === locationId ||
      l.accountLocationPath?.includes(locationId) ||
      l.locationId?.includes(locationId)
  );
}

async function applyProActivation(userId, locationId, subscribedAt) {
  const user = await User.findById(userId);
  if (!user) return { error: 'User not found', status: 404 };

  const loc = findLocation(user, locationId);
  if (!loc) return { error: 'Location not found', status: 404 };

  loc.subscriptionStatus = 'pro';
  loc.subscribedAt = subscribedAt ? new Date(subscribedAt) : new Date();
  await user.save();

  return {
    status: 200,
    payload: {
      success: true,
      locationId: loc.locationId,
      subscriptionStatus: loc.subscriptionStatus,
      subscribedAt: loc.subscribedAt
    }
  };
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

// POST /api/subscription/create-order
// Creates a Razorpay order in INR for either 'pro' or 'credits'
router.post('/create-order', async (req, res) => {
  const { userId, locationId, kind, billingCycle, credits } = req.body;

  if (!userId || !locationId || !kind) {
    return res.status(400).json({ success: false, error: 'Missing userId, locationId, or kind' });
  }

  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
    return res.status(500).json({
      success: false,
      error: 'Razorpay keys not configured on server'
    });
  }

  let amountInr = 0;
  const notes = {
    userId: String(userId),
    locationId: String(locationId),
    kind: String(kind)
  };

  if (kind === 'pro') {
    const cycle = billingCycle === 'yearly' ? 'yearly' : 'monthly';
    amountInr = PRO_AMOUNTS_INR[cycle];
    notes.billingCycle = cycle;
  } else if (kind === 'credits') {
    const packCount = Number(credits);
    amountInr = CREDIT_PACK_AMOUNTS_INR[packCount] || 0;
    if (!amountInr) {
      return res.status(400).json({ success: false, error: 'Invalid credit pack' });
    }
    notes.credits = String(packCount);
  } else {
    return res.status(400).json({ success: false, error: 'Invalid order kind' });
  }

  try {
    const authToken = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');
    const shortId = String(locationId).slice(-10).replace(/[^a-zA-Z0-9_-]/g, '');
    const receipt = `sjbs_${shortId}_${Date.now()}`.slice(0, 40);

    const rzRes = await axios.post(
      'https://api.razorpay.com/v1/orders',
      {
        amount: amountInr * 100, // paise
        currency: 'INR',
        receipt,
        notes
      },
      {
        headers: {
          Authorization: `Basic ${authToken}`,
          'Content-Type': 'application/json'
        }
      }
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
// Verifies Razorpay payment signature and activates PRO or adds credits
router.post('/verify', async (req, res) => {
  const {
    userId,
    locationId,
    kind,
    credits,
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature
  } = req.body;

  if (!userId || !locationId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ success: false, error: 'Missing payment verification fields' });
  }

  if (!RAZORPAY_KEY_SECRET) {
    return res.status(500).json({ success: false, error: 'Razorpay secret not configured on server' });
  }

  const expectedSignature = crypto
    .createHmac('sha256', RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  if (expectedSignature !== razorpay_signature) {
    return res.status(400).json({ success: false, error: 'Invalid payment signature' });
  }

  try {
    if (kind === 'pro') {
      const result = await applyProActivation(userId, locationId, new Date().toISOString());
      if (result.error) return res.status(result.status).json({ success: false, error: result.error });
      return res.json(result.payload);
    }

    if (kind === 'credits') {
      const result = await applyCreditTopUp(userId, locationId, credits);
      if (result.error) return res.status(result.status).json({ success: false, error: result.error });
      return res.json(result.payload);
    }

    return res.status(400).json({ success: false, error: 'Unknown payment kind' });
  } catch (err) {
    console.error('[API /subscription/verify] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Direct fallback routes (kept for quick testing if needed)
router.post('/activate', async (req, res) => {
  const { userId, locationId, subscribedAt } = req.body;
  if (!userId || !locationId) {
    return res.status(400).json({ success: false, error: 'Missing userId or locationId' });
  }
  try {
    const result = await applyProActivation(userId, locationId, subscribedAt);
    if (result.error) return res.status(result.status).json({ success: false, error: result.error });
    return res.json(result.payload);
  } catch (err) {
    console.error('[API /subscription/activate] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/credits', async (req, res) => {
  const { userId, locationId, credits } = req.body;
  const addedCredits = Number(credits) || 0;
  if (!userId || !locationId || addedCredits <= 0) {
    return res.status(400).json({ success: false, error: 'Invalid userId, locationId, or credits' });
  }
  try {
    const result = await applyCreditTopUp(userId, locationId, addedCredits);
    if (result.error) return res.status(result.status).json({ success: false, error: result.error });
    return res.json(result.payload);
  } catch (err) {
    console.error('[API /subscription/credits] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
