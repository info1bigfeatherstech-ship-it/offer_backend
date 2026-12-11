const express = require('express');
const router = express.Router();
const { limiters } = require('../middlewares/rate-limiter.middleware');
const { checkDeliveryAvailability, getDeliveryCharges } = require('../controllers/delivery.controller');

/**
 * Delivery availability / charges are non-mutating quote checks.
 * Use accountRead so they do not burn the shared write bucket
 * (which previously blocked address saves during checkout browsing).
 */

// Public (guest-safe): global optionalAuth already sets req.userId when a token is present.
// Logged-in users still get weight/dims from their server cart; guests may send items[].
router.post('/check-delivery', limiters.accountRead, checkDeliveryAvailability);
router.get('/delivery-charges/:pincode', limiters.accountRead, getDeliveryCharges);

module.exports = router;
