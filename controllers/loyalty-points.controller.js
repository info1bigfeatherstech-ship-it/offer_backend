const mongoose = require('mongoose');
const User = require('../models/User');
const LoyaltyPointLedger = require('../models/LoyaltyPointLedger');
const ReferralRedemption = require('../models/ReferralRedemption');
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
  logger.error(`[loyaltyPoints.controller] ${fallbackCode}`, {
    message: err?.message,
    stack: err?.stack
  });
  return res.status(500).json({
    success: false,
    code: fallbackCode,
    message: fallbackMessage
  });
}

/**
 * Resolve referee display names (name only) for referral ledger rows.
 * Looks up via meta.redemptionId first, then orderId. Never returns email/phone/order.
 */
async function buildRefereeNameMaps(rows = []) {
  const byRedemptionId = new Map();
  const byOrderId = new Map();

  const redemptionIds = [];
  const orderIds = [];

  for (const row of rows) {
    const isReferralRow = row.type === 'referral_reward' || row.type === 'referral_clawback';
    if (!isReferralRow) continue;

    const redemptionId = row.meta?.redemptionId ? String(row.meta.redemptionId) : null;
    if (redemptionId && mongoose.Types.ObjectId.isValid(redemptionId)) {
      redemptionIds.push(redemptionId);
    } else if (row.orderId) {
      orderIds.push(String(row.orderId));
    }
  }

  if (!redemptionIds.length && !orderIds.length) {
    return { byRedemptionId, byOrderId };
  }

  const or = [];
  if (redemptionIds.length) {
    or.push({ _id: { $in: redemptionIds.map((id) => new mongoose.Types.ObjectId(id)) } });
  }
  if (orderIds.length) {
    or.push({ orderId: { $in: [...new Set(orderIds)] } });
  }

  const redemptions = await ReferralRedemption.find({ $or: or })
    .select('_id orderId refereeUserId')
    .populate('refereeUserId', 'name')
    .lean();

  for (const r of redemptions) {
    const name =
      typeof r.refereeUserId?.name === 'string' && r.refereeUserId.name.trim()
        ? r.refereeUserId.name.trim()
        : null;
    if (!name) continue;
    byRedemptionId.set(String(r._id), name);
    if (r.orderId) byOrderId.set(String(r.orderId), name);
  }

  return { byRedemptionId, byOrderId };
}

function pickRefereeName(row, byRedemptionId, byOrderId) {
  const redemptionId = row.meta?.redemptionId ? String(row.meta.redemptionId) : null;
  if (redemptionId && byRedemptionId.has(redemptionId)) {
    return byRedemptionId.get(redemptionId);
  }
  if (row.orderId && byOrderId.has(String(row.orderId))) {
    return byOrderId.get(String(row.orderId));
  }
  return null;
}

/**
 * GET /api/loyalty-points/settings (Public)
 */
exports.getPublicSettings = async (req, res) => {
  try {
    const storefront = req.query?.storefront || req.storefront || 'ecomm';
    const settings = await loyaltyPointsService.getPublicSettings(storefront);
    return res.json({
      success: true,
      code: 'LOYALTY_SETTINGS_OK',
      settings
    });
  } catch (err) {
    return handleError(res, err, 'LOYALTY_SETTINGS_FAILED', 'Failed to load loyalty points settings');
  }
};

/**
 * GET /api/loyalty-points/me (Auth)
 * Syncs balance from ledger and returns wallet summary + public settings.
 */
exports.getMyPoints = async (req, res) => {
  try {
    const userId = req.userId;
    const storefront = req.storefront || 'ecomm';

    await loyaltyPointsService.ensureUserPointsBalanceSynced(userId);

    const [userDoc, settings] = await Promise.all([
      User.findById(userId).select('loyalty').lean(),
      loyaltyPointsService.getPublicSettings(storefront)
    ]);

    const balance = Math.max(0, Math.floor(Number(userDoc?.loyalty?.pointsBalance || 0)));
    const lifetimeEarned = Math.max(0, Math.floor(Number(userDoc?.loyalty?.pointsLifetimeEarned || 0)));
    const lifetimeRedeemed = Math.max(0, Math.floor(Number(userDoc?.loyalty?.pointsLifetimeRedeemed || 0)));
    const redeemRate = Number(settings?.redeemRupeePerPoint || 0);

    return res.json({
      success: true,
      code: 'LOYALTY_ME_OK',
      points: {
        balance,
        lifetimeEarned,
        lifetimeRedeemed,
        approxInr: loyaltyPointsService.round2(balance * redeemRate),
        canRedeem: balance > 0 && redeemRate > 0,
        settings
      }
    });
  } catch (err) {
    return handleError(res, err, 'LOYALTY_ME_FAILED', 'Failed to load loyalty points wallet');
  }
};

/**
 * GET /api/loyalty-points/me/ledger?page=1&limit=20 (Auth)
 */
exports.getMyLedger = async (req, res) => {
  try {
    const userId = req.userId;
    const page = Math.max(1, Math.floor(Number(req.query?.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query?.limit) || 20)));
    const skip = (page - 1) * limit;

    const filter = { userId };

    const [rows, total] = await Promise.all([
      LoyaltyPointLedger.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      LoyaltyPointLedger.countDocuments(filter)
    ]);

    const { byRedemptionId, byOrderId } = await buildRefereeNameMaps(rows);

    // Privacy: strip referee orderId on referral rows; expose name only.
    const entries = rows.map((row) => {
      const isReferralRow = row.type === 'referral_reward' || row.type === 'referral_clawback';
      const refereeName = isReferralRow ? pickRefereeName(row, byRedemptionId, byOrderId) : null;
      return {
        _id: row._id,
        id: row._id,
        type: row.type,
        points: row.points,
        balanceAfter: row.balanceAfter,
        orderId: isReferralRow ? null : row.orderId,
        rupeeValue: row.rupeeValue,
        expiresAt: row.expiresAt,
        note: row.note,
        refereeName,
        createdAt: row.createdAt
      };
    });

    return res.json({
      success: true,
      code: 'LOYALTY_LEDGER_OK',
      entries,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1
      }
    });
  } catch (err) {
    return handleError(res, err, 'LOYALTY_LEDGER_FAILED', 'Failed to load loyalty points history');
  }
};
