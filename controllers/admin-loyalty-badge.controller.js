const mongoose = require('mongoose');
const User = require('../models/User');
const LoyaltyBadgeOfferClaim = require('../models/LoyaltyBadgeOfferClaim');
const loyaltyBadgeService = require('../services/loyaltyBadge.service');
const loyaltyPointsService = require('../services/loyaltyPoints.service');
const logger = require('../utils/logger');

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function handleError(res, err, fallbackCode, fallbackMessage) {
  if (err?.statusCode) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code || fallbackCode,
      message: err.message,
      ...(err.details ? { details: err.details } : {})
    });
  }
  logger.error(`[adminLoyaltyBadge.controller] ${fallbackCode}`, {
    message: err?.message,
    stack: err?.stack
  });
  return res.status(500).json({
    success: false,
    code: fallbackCode,
    message: fallbackMessage
  });
}

// ==================== SETTINGS ====================

exports.getSettings = async (req, res) => {
  try {
    const storefront = req.query?.storefront || req.storefront || 'ecomm';
    const settings = await loyaltyBadgeService.getSettings(storefront);
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_SETTINGS_OK',
      settings
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_SETTINGS_FAILED', 'Failed to load badge settings');
  }
};

exports.updateSettings = async (req, res) => {
  try {
    const storefront = req.body?.storefront || req.query?.storefront || req.storefront || 'ecomm';
    const settings = await loyaltyBadgeService.updateSettings(storefront, req.body || {}, req.userId);
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_SETTINGS_UPDATED',
      message: 'Loyalty badge settings updated successfully',
      settings
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_SETTINGS_UPDATE_FAILED', 'Failed to update badge settings');
  }
};

// ==================== TIERS ====================

exports.listTiers = async (req, res) => {
  try {
    const storefront = req.query?.storefront || req.storefront || 'ecomm';
    const tiers = await loyaltyBadgeService.listTiers(storefront, { activeOnly: false });
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_TIERS_OK',
      tiers
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_TIERS_FAILED', 'Failed to list loyalty badges');
  }
};

exports.createTier = async (req, res) => {
  try {
    const payload = {
      ...(req.body || {}),
      storefront: req.body?.storefront || req.query?.storefront || req.storefront || 'ecomm'
    };
    const tier = await loyaltyBadgeService.createTier(payload, req.userId);
    return res.status(201).json({
      success: true,
      code: 'ADMIN_BADGE_TIER_CREATED',
      message: 'Loyalty badge created successfully',
      tier
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_TIER_CREATE_FAILED', 'Failed to create loyalty badge');
  }
};

exports.updateTier = async (req, res) => {
  try {
    const tier = await loyaltyBadgeService.updateTier(req.params.id, req.body || {}, req.userId);
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_TIER_UPDATED',
      message: 'Loyalty badge updated successfully',
      tier
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_TIER_UPDATE_FAILED', 'Failed to update loyalty badge');
  }
};

exports.toggleTier = async (req, res) => {
  try {
    const tier = await loyaltyBadgeService.toggleTierStatus(req.params.id, req.userId);
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_TIER_TOGGLED',
      message: `Loyalty badge ${tier.isActive ? 'activated' : 'deactivated'} successfully`,
      tier
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_TIER_TOGGLE_FAILED', 'Failed to toggle loyalty badge');
  }
};

exports.deleteTier = async (req, res) => {
  try {
    await loyaltyBadgeService.deleteTier(req.params.id);
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_TIER_DELETED',
      message: 'Loyalty badge deleted successfully'
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_TIER_DELETE_FAILED', 'Failed to delete loyalty badge');
  }
};

// ==================== OFFERS ====================

exports.listOffers = async (req, res) => {
  try {
    const storefront = req.query?.storefront || req.storefront || 'ecomm';
    const offers = await loyaltyBadgeService.listOffers(storefront, {
      badgeId: req.query?.badgeId || null,
      status: req.query?.status || null
    });
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_OFFERS_OK',
      offers
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_OFFERS_FAILED', 'Failed to list badge offers');
  }
};

exports.createOffer = async (req, res) => {
  try {
    const payload = {
      ...(req.body || {}),
      storefront: req.body?.storefront || req.query?.storefront || req.storefront || 'ecomm'
    };
    const offer = await loyaltyBadgeService.createOffer(payload, req.userId);
    return res.status(201).json({
      success: true,
      code: 'ADMIN_BADGE_OFFER_CREATED',
      message: 'Badge offer created successfully',
      offer
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_OFFER_CREATE_FAILED', 'Failed to create badge offer');
  }
};

exports.updateOffer = async (req, res) => {
  try {
    const offer = await loyaltyBadgeService.updateOffer(req.params.id, req.body || {}, req.userId);
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_OFFER_UPDATED',
      message: 'Badge offer updated successfully',
      offer
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_OFFER_UPDATE_FAILED', 'Failed to update badge offer');
  }
};

exports.toggleOffer = async (req, res) => {
  try {
    const offer = await loyaltyBadgeService.toggleOfferStatus(req.params.id, req.userId);
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_OFFER_TOGGLED',
      message: `Badge offer ${offer.isActive ? 'activated' : 'deactivated'} successfully`,
      offer
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_OFFER_TOGGLE_FAILED', 'Failed to toggle badge offer');
  }
};

exports.deleteOffer = async (req, res) => {
  try {
    await loyaltyBadgeService.deleteOffer(req.params.id);
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_OFFER_DELETED',
      message: 'Badge offer deleted successfully'
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_OFFER_DELETE_FAILED', 'Failed to delete badge offer');
  }
};

// ==================== CLAIMS REPORT & FULFILLMENT ====================

exports.listClaims = async (req, res) => {
  try {
    const storefront = loyaltyPointsService.normalizeStorefront(
      req.query?.storefront || req.storefront || 'ecomm'
    );
    const page = Math.max(1, Math.floor(Number(req.query?.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query?.limit) || 20)));
    const skip = (page - 1) * limit;

    const filter = { storefront };
    if (req.query?.offerId && mongoose.Types.ObjectId.isValid(String(req.query.offerId))) {
      filter.offerId = req.query.offerId;
    }
    if (req.query?.badgeId && mongoose.Types.ObjectId.isValid(String(req.query.badgeId))) {
      filter.badgeId = req.query.badgeId;
    }
    const status = String(req.query?.status || '').trim().toLowerCase();
    if (status && LoyaltyBadgeOfferClaim.CLAIM_STATUSES.includes(status)) {
      filter.status = status;
    }

    const search = String(req.query?.search || '').trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      const users = await User.find({ $or: [{ name: rx }, { email: rx }, { phone: rx }] })
        .select('_id')
        .limit(200)
        .lean();
      const userIds = users.map((u) => u._id);
      filter.$or = [
        { orderId: rx },
        { offerTitle: rx },
        { badgeName: rx },
        ...(userIds.length ? [{ userId: { $in: userIds } }] : [])
      ];
    }

    const [claims, total] = await Promise.all([
      LoyaltyBadgeOfferClaim.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('userId', 'name email phone')
        .populate('badgeId', 'name slug badgeColor')
        .populate('offerId', 'title offerType claimMode')
        .lean(),
      LoyaltyBadgeOfferClaim.countDocuments(filter)
    ]);

    return res.json({
      success: true,
      code: 'ADMIN_BADGE_CLAIMS_OK',
      claims,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1
      }
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_CLAIMS_FAILED', 'Failed to list badge offer claims');
  }
};

/**
 * PATCH /api/admin/loyalty-badges/claims/:id/status
 * Body: { status: 'fulfilled' | 'cancelled', adminNote }
 */
exports.updateClaimStatus = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_CLAIM_ID',
        message: 'Invalid claim id'
      });
    }
    const nextStatus = String(req.body?.status || '').trim().toLowerCase();
    if (!['fulfilled', 'cancelled'].includes(nextStatus)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_CLAIM_STATUS',
        message: 'status must be fulfilled or cancelled'
      });
    }

    const claim = await LoyaltyBadgeOfferClaim.findById(id);
    if (!claim) {
      return res.status(404).json({
        success: false,
        code: 'CLAIM_NOT_FOUND',
        message: 'Claim record not found'
      });
    }

    claim.status = nextStatus;
    if (req.body?.adminNote !== undefined) {
      claim.adminNote = String(req.body.adminNote || '').trim().slice(0, 500);
    }
    if (nextStatus === 'fulfilled') {
      claim.fulfilledAt = claim.fulfilledAt || new Date();
      claim.fulfilledBy = req.userId || null;
    } else if (nextStatus === 'cancelled') {
      claim.voidedAt = new Date();
      claim.voidReason = claim.adminNote || 'admin_cancelled';
    }
    await claim.save();

    return res.json({
      success: true,
      code: 'ADMIN_BADGE_CLAIM_UPDATED',
      message: `Claim marked as ${nextStatus}`,
      claim
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_CLAIM_UPDATE_FAILED', 'Failed to update claim status');
  }
};

/**
 * POST /api/admin/loyalty-badges/recalculate-users
 * Body (optional): { storefront, userId, limit }
 */
exports.recalculateUsers = async (req, res) => {
  try {
    const storefront = req.body?.storefront || req.query?.storefront || req.storefront || 'ecomm';
    const { userId = null, limit = 200 } = req.body || {};
    const report = await loyaltyBadgeService.recalculateUsersBadgesBatch({
      storefront,
      userId,
      limit
    });
    return res.json({
      success: true,
      code: 'ADMIN_BADGE_RECALC_OK',
      message: `Recalculated badges for ${report.updated} user(s)`,
      report
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_BADGE_RECALC_FAILED', 'Failed to recalculate user badges');
  }
};
