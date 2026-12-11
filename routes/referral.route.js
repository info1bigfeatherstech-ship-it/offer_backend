const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middlewares/auth.middleware');
const referralController = require('../controllers/referral.controller');

// Public
router.get('/settings', referralController.getPublicSettings);

// Authenticated customer
router.get('/me', verifyToken, referralController.getMyReferral);
router.post('/generate', verifyToken, referralController.generateMyReferralCode);
router.post('/validate', verifyToken, referralController.validateReferralCode);

module.exports = router;
