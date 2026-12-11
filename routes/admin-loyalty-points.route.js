const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middlewares/auth.middleware');
const { authorizeRoles } = require('../middlewares/authorize-roles.middleware');
const adminLoyaltyPointsController = require('../controllers/admin-loyalty-points.controller');

router.use(verifyToken);
router.use(authorizeRoles('admin', 'marketing_manager'));

router.get('/settings', adminLoyaltyPointsController.getSettings);
router.put('/settings', adminLoyaltyPointsController.updateSettings);

router.get('/rules', adminLoyaltyPointsController.listRules);
router.post('/rules', adminLoyaltyPointsController.createRule);
router.put('/rules/:id', adminLoyaltyPointsController.updateRule);
router.delete('/rules/:id', adminLoyaltyPointsController.deleteRule);

router.post('/adjust', adminLoyaltyPointsController.adjustUserPoints);
router.get('/users/:userId', adminLoyaltyPointsController.getUserWalletAndLedger);
router.post('/repair-balances', adminLoyaltyPointsController.repairBalances);

module.exports = router;
