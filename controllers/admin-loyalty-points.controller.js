const mongoose = require('mongoose');
const User = require('../models/User');
const LoyaltyPointLedger = require('../models/LoyaltyPointLedger');
const loyaltyPointsService = require('../services/loyaltyPoints.service');
const logger = require('../utils/logger');

function handleError(res, err, fallbackCode, fallbackMessage) {
  if (err?.statusCode) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code || fallbackCode,
      message: err.message,
      ...(err.details ? { details: err.details } : {})
    });
  }
  logger.error(`[adminLoyaltyPoints.controller] ${fallbackCode}`, {
    message: err?.message,
    stack: err?.stack
  });
  return res.status(500).json({
    success: false,
    code: fallbackCode,
    message: fallbackMessage
  });
}

exports.getSettings = async (req, res) => {
  try {
    const storefront = req.query?.storefront || req.storefront || 'ecomm';
    const settings = await loyaltyPointsService.getSettings(storefront);
    return res.json({
      success: true,
      code: 'ADMIN_LOYALTY_SETTINGS_OK',
      settings
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_LOYALTY_SETTINGS_FAILED', 'Failed to fetch loyalty points settings');
  }
};

exports.updateSettings = async (req, res) => {
  try {
    const storefront = req.body?.storefront || req.query?.storefront || req.storefront || 'ecomm';
    const settings = await loyaltyPointsService.updateSettings(storefront, req.body || {}, req.userId);
    return res.json({
      success: true,
      code: 'ADMIN_LOYALTY_SETTINGS_UPDATED',
      message: 'Loyalty points settings updated successfully',
      settings
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_LOYALTY_SETTINGS_UPDATE_FAILED', 'Failed to update loyalty points settings');
  }
};

exports.listRules = async (req, res) => {
  try {
    const storefront = req.query?.storefront || req.storefront || 'ecomm';
    const rules = await loyaltyPointsService.listEarnRules(storefront);
    return res.json({
      success: true,
      code: 'ADMIN_LOYALTY_RULES_OK',
      rules
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_LOYALTY_RULES_FAILED', 'Failed to list loyalty earn rules');
  }
};

exports.createRule = async (req, res) => {
  try {
    const payload = {
      ...(req.body || {}),
      storefront: req.body?.storefront || req.query?.storefront || req.storefront || 'ecomm'
    };
    const rule = await loyaltyPointsService.createEarnRule(payload, req.userId);
    return res.status(201).json({
      success: true,
      code: 'ADMIN_LOYALTY_RULE_CREATED',
      message: 'Loyalty earn rule created',
      rule
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_LOYALTY_RULE_CREATE_FAILED', 'Failed to create loyalty earn rule');
  }
};

exports.updateRule = async (req, res) => {
  try {
    const rule = await loyaltyPointsService.updateEarnRule(req.params.id, req.body || {}, req.userId);
    return res.json({
      success: true,
      code: 'ADMIN_LOYALTY_RULE_UPDATED',
      message: 'Loyalty earn rule updated',
      rule
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_LOYALTY_RULE_UPDATE_FAILED', 'Failed to update loyalty earn rule');
  }
};

exports.deleteRule = async (req, res) => {
  try {
    await loyaltyPointsService.deleteEarnRule(req.params.id);
    return res.json({
      success: true,
      code: 'ADMIN_LOYALTY_RULE_DELETED',
      message: 'Loyalty earn rule deleted'
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_LOYALTY_RULE_DELETE_FAILED', 'Failed to delete loyalty earn rule');
  }
};

/**
 * POST /api/admin/loyalty-points/adjust
 * Body: { userId, points, note, storefront }
 */
exports.adjustUserPoints = async (req, res) => {
  try {
    const { userId, points, note, storefront } = req.body || {};
    const sf = storefront || req.query?.storefront || req.storefront || 'ecomm';

    const result = await loyaltyPointsService.manualAdjustPoints({
      userId,
      points,
      note,
      storefront: sf,
      adminUserId: req.userId
    });

    return res.json({
      success: true,
      code: 'ADMIN_LOYALTY_ADJUSTED',
      message: 'Customer loyalty points adjusted successfully',
      balanceAfter: result.balanceAfter,
      ledger: result.ledger
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_LOYALTY_ADJUST_FAILED', 'Failed to adjust loyalty points');
  }
};

/**
 * GET /api/admin/loyalty-points/users/:userId?page=1&limit=20&repair=1
 */
exports.getUserWalletAndLedger = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(userId))) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_USER_ID',
        message: 'Invalid userId'
      });
    }

    const shouldRepair = String(req.query?.repair || '') === '1' || String(req.query?.repair || '').toLowerCase() === 'true';
    let repairReport = null;
    if (shouldRepair) {
      repairReport = await loyaltyPointsService.repairUserPointsBalanceFromLedger(userId, { force: false });
    }

    const page = Math.max(1, Math.floor(Number(req.query?.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query?.limit) || 20)));
    const skip = (page - 1) * limit;

    const [user, entries, total] = await Promise.all([
      User.findById(userId).select('name email phone loyalty accountScope userType').lean(),
      LoyaltyPointLedger.find({ userId })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      LoyaltyPointLedger.countDocuments({ userId })
    ]);

    if (!user) {
      return res.status(404).json({
        success: false,
        code: 'USER_NOT_FOUND',
        message: 'User not found'
      });
    }

    return res.json({
      success: true,
      code: 'ADMIN_LOYALTY_USER_OK',
      user: {
        _id: user._id,
        name: user.name || null,
        email: user.email || null,
        phone: user.phone || null,
        accountScope: user.accountScope || 'ecomm',
        loyalty: {
          pointsBalance: Math.max(0, Math.floor(Number(user.loyalty?.pointsBalance || 0))),
          pointsLifetimeEarned: Math.max(0, Math.floor(Number(user.loyalty?.pointsLifetimeEarned || 0))),
          pointsLifetimeRedeemed: Math.max(0, Math.floor(Number(user.loyalty?.pointsLifetimeRedeemed || 0)))
        }
      },
      ...(repairReport ? { repairReport } : {}),
      entries,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1
      }
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_LOYALTY_USER_FAILED', 'Failed to fetch user loyalty wallet');
  }
};

/**
 * POST /api/admin/loyalty-points/repair-balances
 * Body (optional): { userId, force, limit }
 */
exports.repairBalances = async (req, res) => {
  try {
    const { userId = null, force = false, limit = 200 } = req.body || {};
    const report = await loyaltyPointsService.repairBalancesBatch({ userId, force, limit });
    return res.json({
      success: true,
      code: 'ADMIN_LOYALTY_REPAIR_OK',
      message: `Scanned ${report.scanned} user(s); repaired ${report.repaired}`,
      report
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_LOYALTY_REPAIR_FAILED', 'Failed to repair loyalty balances');
  }
};
