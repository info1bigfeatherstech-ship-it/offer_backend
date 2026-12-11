const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middlewares/auth.middleware');
const { limiters } = require('../middlewares/rate-limiter.middleware');
const creditPointsController = require('../controllers/credit-points.controller');

/**
 * Credit-points customer routes are reads only. Limit after verifyToken
 * so the bucket is per userId. No blanket write mount in server.js.
 */

router.get('/me', verifyToken, limiters.accountRead, creditPointsController.getMyCreditPoints);
router.get('/me/ledger', verifyToken, limiters.accountRead, creditPointsController.getMyLedger);

module.exports = router;
