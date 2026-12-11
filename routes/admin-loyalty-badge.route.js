const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middlewares/auth.middleware');
const { authorizeRoles } = require('../middlewares/authorize-roles.middleware');
const adminLoyaltyBadgeController = require('../controllers/admin-loyalty-badge.controller');

router.use(verifyToken);
router.use(authorizeRoles('admin', 'marketing_manager'));

// Settings
router.get('/settings', adminLoyaltyBadgeController.getSettings);
router.put('/settings', adminLoyaltyBadgeController.updateSettings);

// Badge Tiers CRUD
router.get('/tiers', adminLoyaltyBadgeController.listTiers);
router.post('/tiers', adminLoyaltyBadgeController.createTier);
router.put('/tiers/:id', adminLoyaltyBadgeController.updateTier);
router.patch('/tiers/:id/toggle', adminLoyaltyBadgeController.toggleTier);
router.delete('/tiers/:id', adminLoyaltyBadgeController.deleteTier);

// Badge Offers CRUD
router.get('/offers', adminLoyaltyBadgeController.listOffers);
router.post('/offers', adminLoyaltyBadgeController.createOffer);
router.put('/offers/:id', adminLoyaltyBadgeController.updateOffer);
router.patch('/offers/:id/toggle', adminLoyaltyBadgeController.toggleOffer);
router.delete('/offers/:id', adminLoyaltyBadgeController.deleteOffer);

// Claims & Recalculation
router.get('/claims', adminLoyaltyBadgeController.listClaims);
router.patch('/claims/:id/status', adminLoyaltyBadgeController.updateClaimStatus);
router.post('/recalculate-users', adminLoyaltyBadgeController.recalculateUsers);

module.exports = router;
