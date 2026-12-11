const User = require('../models/User');
const Order = require('../models/Order');
const ReferralCode = require('../models/ReferralCode');
const ReferralRedemption = require('../models/ReferralRedemption');
const referralService = require('../services/referral.service');
const loyaltyPointsService = require('../services/loyaltyPoints.service');
const logger = require('../utils/logger');

function shapePerson(userDoc) {
  if (!userDoc) return null;
  return {
    _id: userDoc._id,
    name: userDoc.name || null,
    email: userDoc.email || null,
    phone: userDoc.phone || null
  };
}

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
  logger.error(`[adminReferral.controller] ${fallbackCode}`, {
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
 * GET /api/admin/referral/settings?storefront=ecomm
 */
exports.getSettings = async (req, res) => {
  try {
    const storefront = req.query?.storefront || req.storefront || 'ecomm';
    const settings = await referralService.getAdminSettings(storefront);
    return res.json({
      success: true,
      code: 'ADMIN_REFERRAL_SETTINGS_OK',
      settings
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_REFERRAL_SETTINGS_FAILED', 'Failed to load referral settings');
  }
};

/**
 * PUT /api/admin/referral/settings
 */
exports.updateSettings = async (req, res) => {
  try {
    const storefront = req.body?.storefront || req.query?.storefront || req.storefront || 'ecomm';
    const settings = await referralService.updateSettings(storefront, req.body || {}, req.userId);
    return res.json({
      success: true,
      code: 'ADMIN_REFERRAL_SETTINGS_UPDATED',
      message: 'Referral settings updated successfully',
      settings
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_REFERRAL_SETTINGS_UPDATE_FAILED', 'Failed to update referral settings');
  }
};

/**
 * GET /api/admin/referral/codes?storefront=ecomm&page=1&limit=20&search=
 */
exports.listCodes = async (req, res) => {
  try {
    const storefront = loyaltyPointsService.normalizeStorefront(
      req.query?.storefront || req.storefront || 'ecomm'
    );
    const page = Math.max(1, Math.floor(Number(req.query?.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query?.limit) || 20)));
    const skip = (page - 1) * limit;
    const search = String(req.query?.search || '').trim();

    const filter = { storefront };
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      const matchingUsers = await User.find({
        $or: [{ name: rx }, { email: rx }, { phone: rx }]
      })
        .select('_id')
        .limit(200)
        .lean();
      const userIds = matchingUsers.map((u) => u._id);
      filter.$or = [{ code: rx }, ...(userIds.length ? [{ ownerUserId: { $in: userIds } }] : [])];
    }

    const [codes, total] = await Promise.all([
      ReferralCode.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('ownerUserId', 'name email phone loyalty')
        .lean(),
      ReferralCode.countDocuments(filter)
    ]);

    const codeIds = codes.map((c) => c._id);
    const statsAgg = codeIds.length
      ? await ReferralRedemption.aggregate([
          { $match: { referralCodeId: { $in: codeIds } } },
          {
            $group: {
              _id: '$referralCodeId',
              totalUses: { $sum: 1 },
              completedUses: {
                $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] }
              },
              pendingUses: {
                $sum: { $cond: [{ $eq: ['$status', 'reserved'] }, 1, 0] }
              },
              voidedUses: {
                $sum: { $cond: [{ $eq: ['$status', 'voided'] }, 1, 0] }
              },
              clawedBackUses: {
                $sum: { $cond: [{ $eq: ['$status', 'clawed_back'] }, 1, 0] }
              },
              totalRewardPoints: {
                $sum: { $cond: ['$rewardCredited', '$rewardPoints', 0] }
              },
              totalDiscountInr: {
                $sum: {
                  $cond: [{ $in: ['$status', ['reserved', 'completed']] }, '$discountInr', 0]
                }
              }
            }
          }
        ])
      : [];

    const statsMap = new Map(statsAgg.map((s) => [String(s._id), s]));

    const items = codes.map((c) => {
      const st = statsMap.get(String(c._id)) || {
        totalUses: 0,
        completedUses: 0,
        pendingUses: 0,
        voidedUses: 0,
        clawedBackUses: 0,
        totalRewardPoints: 0,
        totalDiscountInr: 0
      };
      return {
        _id: c._id,
        storefront: c.storefront,
        code: c.code,
        seq: c.seq,
        generatedAt: c.generatedAt || c.createdAt,
        owner: c.ownerUserId
          ? {
              _id: c.ownerUserId._id,
              name: c.ownerUserId.name || null,
              email: c.ownerUserId.email || null,
              phone: c.ownerUserId.phone || null,
              pointsBalance: Math.max(0, Math.floor(Number(c.ownerUserId.loyalty?.pointsBalance || 0)))
            }
          : null,
        completedUses: st.completedUses,
        pendingUses: st.pendingUses,
        pointsAwarded: st.totalRewardPoints,
        stats: {
          totalUses: st.totalUses,
          completedUses: st.completedUses,
          pendingUses: st.pendingUses,
          voidedUses: st.voidedUses,
          clawedBackUses: st.clawedBackUses,
          totalRewardPoints: st.totalRewardPoints,
          pointsAwarded: st.totalRewardPoints,
          totalDiscountInr: loyaltyPointsService.round2(st.totalDiscountInr)
        }
      };
    });

    return res.json({
      success: true,
      code: 'ADMIN_REFERRAL_CODES_OK',
      codes: items,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1
      }
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_REFERRAL_CODES_FAILED', 'Failed to list referral codes');
  }
};

/**
 * GET /api/admin/referral/codes/:code?storefront=ecomm
 */
exports.getCodeDetail = async (req, res) => {
  try {
    const storefront = loyaltyPointsService.normalizeStorefront(
      req.query?.storefront || req.storefront || 'ecomm'
    );
    const normalizedCode = referralService.normalizeReferralCode(req.params.code);

    const codeDoc = await ReferralCode.findOne({ storefront, code: normalizedCode })
      .populate('ownerUserId', 'name email phone loyalty')
      .lean();

    if (!codeDoc) {
      return res.status(404).json({
        success: false,
        code: 'REFERRAL_CODE_NOT_FOUND',
        message: 'Referral code not found'
      });
    }

    const redemptions = await ReferralRedemption.find({ referralCodeId: codeDoc._id })
      .sort({ createdAt: -1 })
      .populate('refereeUserId', 'name email phone')
      .lean();

    const shapedRedemptions = redemptions.map((r) => ({
      _id: r._id,
      code: r.code,
      status: r.status,
      orderId: r.orderId,
      rewardPoints: r.rewardPoints,
      rewardCredited: Boolean(r.rewardCredited),
      discountInr: loyaltyPointsService.round2(Number(r.discountInr || 0)),
      refereeName:
        typeof r.refereeUserId?.name === 'string' && r.refereeUserId.name.trim()
          ? r.refereeUserId.name.trim()
          : null,
      refereeUserId: shapePerson(r.refereeUserId),
      createdAt: r.createdAt,
      completedAt: r.completedAt
    }));

    const totalDiscountRedeemed = loyaltyPointsService.round2(
      shapedRedemptions
        .filter((r) => r.status === 'reserved' || r.status === 'completed')
        .reduce((sum, r) => sum + Number(r.discountInr || 0), 0)
    );

    const owner = codeDoc.ownerUserId
      ? {
          _id: codeDoc.ownerUserId._id,
          name: codeDoc.ownerUserId.name || null,
          email: codeDoc.ownerUserId.email || null,
          phone: codeDoc.ownerUserId.phone || null,
          pointsBalance: Math.max(0, Math.floor(Number(codeDoc.ownerUserId.loyalty?.pointsBalance || 0)))
        }
      : null;

    return res.json({
      success: true,
      code: 'ADMIN_REFERRAL_CODE_DETAIL_OK',
      referralCode: {
        _id: codeDoc._id,
        storefront: codeDoc.storefront,
        code: codeDoc.code,
        seq: codeDoc.seq,
        generatedAt: codeDoc.generatedAt || codeDoc.createdAt,
        owner
      },
      // Flat helpers for older admin UI bindings
      code: codeDoc.code,
      owner,
      totalDiscountRedeemed,
      redemptions: shapedRedemptions,
      users: shapedRedemptions
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_REFERRAL_CODE_DETAIL_FAILED', 'Failed to load referral code details');
  }
};

/**
 * GET /api/admin/referral/redemptions?storefront=ecomm&page=1&limit=20&status=&search=
 */
exports.listRedemptions = async (req, res) => {
  try {
    const storefront = loyaltyPointsService.normalizeStorefront(
      req.query?.storefront || req.storefront || 'ecomm'
    );
    const page = Math.max(1, Math.floor(Number(req.query?.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query?.limit) || 20)));
    const skip = (page - 1) * limit;
    const status = String(req.query?.status || '').trim().toLowerCase();
    const search = String(req.query?.search || '').trim();

    const filter = { storefront };
    if (status && ReferralRedemption.REDEMPTION_STATUSES.includes(status)) {
      filter.status = status;
    }

    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      const matchingUsers = await User.find({
        $or: [{ name: rx }, { email: rx }, { phone: rx }]
      })
        .select('_id')
        .limit(200)
        .lean();
      const userIds = matchingUsers.map((u) => u._id);
      filter.$or = [
        { code: rx },
        { orderId: rx },
        ...(userIds.length
          ? [{ ownerUserId: { $in: userIds } }, { refereeUserId: { $in: userIds } }]
          : [])
      ];
    }

    const [redemptions, total] = await Promise.all([
      ReferralRedemption.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('ownerUserId', 'name email phone')
        .populate('refereeUserId', 'name email phone')
        .lean(),
      ReferralRedemption.countDocuments(filter)
    ]);

    const orderIds = [...new Set(redemptions.map((r) => r.orderId).filter(Boolean))];
    const orderTotalById = new Map();
    if (orderIds.length) {
      const orders = await Order.find({ orderId: { $in: orderIds } })
        .select('orderId totalAmount subtotal')
        .lean();
      for (const o of orders) {
        const totalAmt = Number(o.totalAmount ?? o.subtotal ?? 0);
        orderTotalById.set(String(o.orderId), loyaltyPointsService.round2(totalAmt));
      }
    }

    const shaped = redemptions.map((r) => {
      const owner = shapePerson(r.ownerUserId);
      const referee = shapePerson(r.refereeUserId);
      const discountInr = loyaltyPointsService.round2(Number(r.discountInr || 0));
      return {
        _id: r._id,
        id: r._id,
        storefront: r.storefront,
        code: r.code,
        referralCode: r.code,
        orderId: r.orderId,
        orderTotal: orderTotalById.get(String(r.orderId)) ?? null,
        discountInr,
        discountGiven: discountInr,
        rewardPoints: Math.max(0, Math.floor(Number(r.rewardPoints || 0))),
        rewardCredited: Boolean(r.rewardCredited),
        status: r.status,
        owner,
        ownerName: owner?.name || null,
        refereeUserId: referee,
        refereeName: referee?.name || null,
        createdAt: r.createdAt,
        completedAt: r.completedAt,
        voidedAt: r.voidedAt,
        clawedBackAt: r.clawedBackAt
      };
    });

    return res.json({
      success: true,
      code: 'ADMIN_REFERRAL_REDEMPTIONS_OK',
      redemptions: shaped,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1
      }
    });
  } catch (err) {
    return handleError(res, err, 'ADMIN_REFERRAL_REDEMPTIONS_FAILED', 'Failed to list referral redemptions');
  }
};
