const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middlewares/auth.middleware');
const { limiters } = require('../middlewares/rate-limiter.middleware');
const loyaltyBadgeController = require('../controllers/loyalty-badge.controller');

/**
 * Reads use accountRead; claim uses write. Validate is a checkout check
 * (non-mutating) so it shares the read bucket. Limit after verifyToken
 * on authed routes for per-user keys. No blanket write mount in server.js.
 */

// Public
router.get('/tiers', limiters.accountRead, loyaltyBadgeController.getPublicTiers);

// Authenticated customer
router.get('/me', verifyToken, limiters.accountRead, loyaltyBadgeController.getMyBadgeDashboard);
router.post(
  '/offers/:offerId/validate',
  verifyToken,
  limiters.accountRead,
  loyaltyBadgeController.validateCheckoutOffer
);
router.post(
  '/offers/:offerId/claim',
  verifyToken,
  limiters.write,
  loyaltyBadgeController.claimStandaloneOffer
);

module.exports = router;
