const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../models/User');

function findLocation(user, locationId) {
  return (user.locations || []).find(
    (l) =>
      l.locationId === locationId ||
      l.accountLocationPath?.includes(locationId) ||
      l.locationId?.includes(locationId)
  );
}

// POST /api/subscription/activate
// Activates PRO for upcoming reviews strictly from the activation timestamp
router.post('/activate', async (req, res) => {
  const { userId, locationId, subscribedAt } = req.body;

  if (!userId || !locationId) {
    return res.status(400).json({ success: false, error: 'Missing userId or locationId' });
  }

  try {
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const loc = findLocation(user, locationId);
    if (!loc) {
      return res.status(404).json({ success: false, error: 'Location not found' });
    }

    const activationDate = subscribedAt ? new Date(subscribedAt) : new Date();
    loc.subscriptionStatus = 'pro';
    loc.subscribedAt = activationDate;

    await user.save();

    return res.json({
      success: true,
      locationId: loc.locationId,
      subscriptionStatus: loc.subscriptionStatus,
      subscribedAt: loc.subscribedAt
    });
  } catch (err) {
    console.error('[API /subscription/activate] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/subscription/credits
// Adds purchased reply credits and resets BackfillState so older unreplied reviews get scanned
router.post('/credits', async (req, res) => {
  const { userId, locationId, credits, autoTopUp } = req.body;
  const addedCredits = Number(credits) || 0;

  if (!userId || !locationId || addedCredits <= 0) {
    return res.status(400).json({ success: false, error: 'Invalid userId, locationId, or credits' });
  }

  try {
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const loc = findLocation(user, locationId);
    if (!loc) {
      return res.status(404).json({ success: false, error: 'Location not found' });
    }

    const bonus = autoTopUp && !loc.autoTopUpBonusClaimed ? 25 : 0;
    if (bonus > 0) {
      loc.autoTopUpBonusClaimed = true;
    }

    loc.replyCredits = (loc.replyCredits || 0) + addedCredits + bonus;
    await user.save();

    const BackfillState = mongoose.models.BackfillState;
    if (BackfillState) {
      await BackfillState.updateOne(
        { locationId: loc.locationId },
        { $set: { scanCompleted: false, nextPageToken: null } }
      );
    }

    return res.json({
      success: true,
      locationId: loc.locationId,
      replyCredits: loc.replyCredits,
      bonusApplied: bonus
    });
  } catch (err) {
    console.error('[API /subscription/credits] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
