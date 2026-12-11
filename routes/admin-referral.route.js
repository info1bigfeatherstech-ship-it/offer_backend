const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middlewares/auth.middleware');
const { authorizeRoles } = require('../middlewares/authorize-roles.middleware');
const adminReferralController = require('../controllers/admin-referral.controller');

router.use(verifyToken);
router.use(authorizeRoles('admin', 'marketing_manager'));

router.get('/settings', adminReferralController.getSettings);
router.put('/settings', adminReferralController.updateSettings);

router.get('/codes', adminReferralController.listCodes);
router.get('/codes/:code', adminReferralController.getCodeDetail);
router.get('/redemptions', adminReferralController.listRedemptions);

module.exports = router;
