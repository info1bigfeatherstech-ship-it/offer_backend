'use strict';

const express = require('express');
const { verifyToken } = require('../../middlewares/auth.middleware');
const { limiters } = require('../../middlewares/rate-limiter.middleware');
const {
  requireWholesaleUserForWholesaleStorefront,
} = require('../../middlewares/storefront.middleware');
const {
  getEligibility,
  quoteSameDay,
  confirmSameDay,
} = require('../controllers/sameDayDelivery.public.controller');

const router = express.Router();

/**
 * Eligibility is a read check (accountRead). Quote/confirm keep dedicated
 * checkout limiters. Limiters AFTER verifyToken for per-user buckets.
 * server.js still mounts quote/confirm path prefixes for defense-in-depth;
 * in-route limiters are the source of truth for authenticated buckets.
 */

router.use(verifyToken);
router.use(requireWholesaleUserForWholesaleStorefront);

router.get('/eligibility', limiters.accountRead, getEligibility);
router.post('/quote', limiters.checkoutQuote, quoteSameDay);
router.post('/confirm', limiters.checkoutConfirm, confirmSameDay);

module.exports = router;
