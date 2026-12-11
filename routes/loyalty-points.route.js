const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middlewares/auth.middleware');
const { limiters } = require('../middlewares/rate-limiter.middleware');
const loyaltyPointsController = require('../controllers/loyalty-points.controller');

/**
 * All loyalty-points routes are reads. Limit after verifyToken on authed
 * routes so the bucket is per userId (same pattern as push.route.js).
 * Do not remount a blanket /api/loyalty-points write limiter in server.js.
 */

// Public
router.get('/settings', limiters.accountRead, loyaltyPointsController.getPublicSettings);

// Authenticated customer
router.get('/me', verifyToken, limiters.accountRead, loyaltyPointsController.getMyPoints);
router.get('/me/ledger', verifyToken, limiters.accountRead, loyaltyPointsController.getMyLedger);

module.exports = router;
