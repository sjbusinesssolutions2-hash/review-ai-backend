const express = require('express');
const router = express.Router();
const passport = require('passport');
const crypto = require('crypto');
const { google } = require('googleapis');
const User = require('../models/User');
const { fetchLocationReviews } = require('../services/gbpService');

const frontendBaseUrl = process.env.FRONTEND_URL || 'https://sjbusinesssolutions2-hash.github.io/review-ai-app';

const DEMO_REVIEWER_EMAIL = (process.env.DEMO_REVIEWER_EMAIL || 'reviewer@sjbs.ai').trim().toLowerCase();
const DEMO_REVIEWER_PASSWORD = (process.env.DEMO_REVIEWER_PASSWORD || 'Razorpay@2026').trim();

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function getOrCreateDemoReviewerUser() {
  const demoGoogleId = 'demo_razorpay_reviewer_account';
  let user = await User.findOne({ $or: [{ googleId: demoGoogleId }, { email: DEMO_REVIEWER_EMAIL }] });

  const sampleLocations = [
    {
      locationId: 'locations/demo-loc-01',
      accountLocationPath: 'accounts/demo-acc-01/locations/demo-loc-01',
      locationName: 'SJbs Demo Store',
      rating: 4.8,
      reviewCount: 142,
      address: 'Alkapuri, Vadodara, Gujarat 390007',
      subscriptionStatus: 'free',
      autoReplyEnabled: false,
      replyCredits: 0
    },
    {
      locationId: 'locations/demo-loc-02',
      accountLocationPath: 'accounts/demo-acc-01/locations/demo-loc-02',
      locationName: 'SJbs Demo Express Branch',
      rating: 4.5,
      reviewCount: 64,
      address: 'SG Highway, Ahmedabad, Gujarat 380054',
      subscriptionStatus: 'free',
      autoReplyEnabled: false,
      replyCredits: 0
    }
  ];

  if (!user) {
    user = new User({
      googleId: demoGoogleId,
      displayName: 'Razorpay Reviewer',
      email: DEMO_REVIEWER_EMAIL,
      avatar: '',
      subscriptionStatus: 'free',
      locations: sampleLocations
    });
    await user.save();
  } else {
    user.displayName = user.displayName || 'Razorpay Reviewer';
    user.email = DEMO_REVIEWER_EMAIL;
    user.subscriptionStatus = 'free';
    if (!Array.isArray(user.locations) || user.locations.length === 0) {
      user.locations = sampleLocations;
    } else {
      user.locations = user.locations.map((loc) => {
        const plain = loc.toObject ? loc.toObject() : { ...loc };
        return {
          ...plain,
          subscriptionStatus: 'free',
          autoReplyEnabled: false
        };
      });
    }
    await user.save();
  }

  return user;
}

router.get('/google', passport.authenticate('google', {
  scope: [
    'profile',
    'email',
    'https://www.googleapis.com/auth/business.manage'
  ],
  accessType: 'offline',
  prompt: 'consent'
}));

router.get('/google/callback',
  passport.authenticate('google', { failureRedirect: `${frontendBaseUrl}/login.html` }),
  async (req, res) => {
    try {
      const user = req.user;
      const oauth2Client = new google.auth.OAuth2();
      oauth2Client.setCredentials({ access_token: user.accessToken });

      let accounts = [];
      try {
        const mybusinessaccountmanagement = google.mybusinessaccountmanagement({ version: 'v1', auth: oauth2Client });
        const accountsRes = await mybusinessaccountmanagement.accounts.list();
        accounts = accountsRes.data.accounts || [];
      } catch (accErr) {
        if (accErr.code === 403 || accErr.status === 403) {
          console.warn(`[OAuth] No Business Profile access or permission declined for ${user.email || user._id}. Continuing with 0 locations.`);
        } else {
          throw accErr;
        }
      }

      for (const acc of accounts) {
        try {
          const accountId = acc.name.split('/')[1];

          const mybusinessinfo = google.mybusinessbusinessinformation({ version: 'v1', auth: oauth2Client });
          const locsRes = await mybusinessinfo.accounts.locations.list({
            parent: acc.name,
            readMask: 'name,title,storefrontAddress'
          });

          if (locsRes.data.locations) {
            for (const loc of locsRes.data.locations) {
              const locationId = loc.name.split('/')[1];
              const fullAccountLocationPath = `accounts/${accountId}/locations/${locationId}`;

              const reviewData = await fetchLocationReviews(user.accessToken, acc.name, loc.name);
              const addressStr = loc.storefrontAddress && loc.storefrontAddress.addressLines ? loc.storefrontAddress.addressLines.join(', ') : '';

              const existingLocIndex = user.locations.findIndex(l => l.locationId === loc.name || l.accountLocationPath === fullAccountLocationPath);

              if (existingLocIndex !== -1) {
                user.locations[existingLocIndex].locationName = loc.title;
                user.locations[existingLocIndex].accountLocationPath = fullAccountLocationPath;
                user.locations[existingLocIndex].rating = reviewData.rating;
                user.locations[existingLocIndex].reviewCount = reviewData.reviewCount;
                user.locations[existingLocIndex].address = addressStr;
              } else {
                user.locations.push({
                  locationId: loc.name,
                  accountLocationPath: fullAccountLocationPath,
                  locationName: loc.title,
                  rating: reviewData.rating,
                  reviewCount: reviewData.reviewCount,
                  address: addressStr,
                  subscriptionStatus: 'free',
                  autoReplyEnabled: false
                });
              }
            }
          }
        } catch (e) {
          console.warn('Location listing notice:', e.message);
        }
      }

      await user.save();

      const userName = encodeURIComponent(user.displayName || 'User');
      const userEmail = encodeURIComponent(user.email || '');

      res.redirect(`${frontendBaseUrl}/inbox.html?userId=${user._id}&userName=${userName}&userEmail=${userEmail}`);
    } catch (err) {
      console.error('OAuth Callback Error:', err);
      res.redirect(`${frontendBaseUrl}/inbox.html?userId=${req.user._id}&userName=${encodeURIComponent(req.user.displayName || 'User')}`);
    }
  }
);

// Reviewer / Razorpay Verification Test Account Login
router.post('/demo-login', async (req, res) => {
  try {
    if (process.env.DISABLE_DEMO_LOGIN === 'true') {
      return res.status(403).json({ success: false, message: 'Demo reviewer login is currently disabled.' });
    }

    const { email, password, quickDemo } = req.body || {};
    const isQuickDemo = quickDemo === true;

    if (!isQuickDemo) {
      const normalizedEmail = String(email || '').trim().toLowerCase();
      const rawPassword = String(password || '').trim();

      if (!safeCompare(normalizedEmail, DEMO_REVIEWER_EMAIL) || !safeCompare(rawPassword, DEMO_REVIEWER_PASSWORD)) {
        return res.status(401).json({ success: false, message: 'Invalid test account email or password.' });
      }
    }

    const demoUser = await getOrCreateDemoReviewerUser();

    req.login(demoUser, (loginErr) => {
      if (loginErr) {
        console.warn('[Demo Login Session Notice]:', loginErr.message);
      }

      const userObj = demoUser.toObject ? demoUser.toObject() : { ...demoUser };
      delete userObj.accessToken;
      delete userObj.refreshToken;

      const userName = encodeURIComponent(demoUser.displayName || 'Razorpay Reviewer');
      const userEmail = encodeURIComponent(demoUser.email || DEMO_REVIEWER_EMAIL);

      return res.status(200).json({
        success: true,
        user: userObj,
        redirectUrl: `inbox.html?userId=${demoUser._id}&userName=${userName}&userEmail=${userEmail}`
      });
    });
  } catch (err) {
    console.error('[Demo Login Error]:', err);
    return res.status(500).json({ success: false, message: 'Could not sign in to test account. Please try again.' });
  }
});

router.get('/logout', (req, res) => {
  req.logout((err) => {
    if (req.session) {
      req.session.destroy(() => {
        res.clearCookie('connect.sid');
        res.json({ success: true });
      });
    } else {
      res.clearCookie('connect.sid');
      res.json({ success: true });
    }
  });
});

module.exports = router;
