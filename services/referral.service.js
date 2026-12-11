const mongoose = require('mongoose');
const User = require('../models/User');
const ReferralSettings = require('../models/ReferralSettings');
const ReferralCode = require('../models/ReferralCode');
const ReferralCounter = require('../models/ReferralCounter');
const ReferralRedemption = require('../models/ReferralRedemption');
const LoyaltyPointLedger = require('../models/LoyaltyPointLedger');
const loyaltyPointsService = require('./loyaltyPoints.service');
const logger = require('../utils/logger');

const REFERRAL_CODE_REGEX = /^RF-\d+$/i;
const round2 = loyaltyPointsService.round2;

function isReferralCodeFormat(code) {
  return REFERRAL_CODE_REGEX.test(String(code || '').trim());
}

function normalizeReferralCode(code) {
  return String(code || '').trim().toUpperCase();
}

function formatReferralCode(seq) {
  return `RF-${String(Math.max(1, Math.floor(Number(seq) || 1))).padStart(3, '0')}`;
}

function createServiceError(statusCode, code, message, details = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

function isDuplicateKeyError(err) {
  return Boolean(err && (err.code === 11000 || err.code === 11001));
}

async function getSettings(storefront = 'ecomm', { session = null } = {}) {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  let q = ReferralSettings.findOne({ storefront: sf });
  if (session) q = q.session(session);
  let doc = await q.lean();
  if (doc) return doc;

  try {
    const created = await ReferralSettings.create(
      [{ storefront: sf }],
      session ? { session } : undefined
    );
    return created[0].toObject();
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      let retryQ = ReferralSettings.findOne({ storefront: sf });
      if (session) retryQ = retryQ.session(session);
      const existing = await retryQ.lean();
      if (existing) return existing;
    }
    throw err;
  }
}

function formatPublicSettings(settings) {
  if (!settings) return null;
  return {
    storefront: settings.storefront || 'ecomm',
    enabled: Boolean(settings.enabled),
    discountType: settings.discountType === 'fixed' ? 'fixed' : 'percentage',
    discountValue: round2(Number(settings.discountValue ?? 8)),
    maxDiscountAmount:
      settings.maxDiscountAmount != null && Number(settings.maxDiscountAmount) > 0
        ? round2(Number(settings.maxDiscountAmount))
        : null,
    minOrderValue: round2(Number(settings.minOrderValue ?? 0)),
    rewardPoints: Math.max(0, Math.floor(Number(settings.rewardPoints ?? 80)))
  };
}

async function getPublicSettings(storefront = 'ecomm') {
  const settings = await getSettings(storefront);
  return formatPublicSettings(settings);
}

async function getAdminSettings(storefront = 'ecomm') {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  const [refSettings, loyaltySettings] = await Promise.all([
    getSettings(sf),
    loyaltyPointsService.getSettings(sf)
  ]);
  return {
    ...refSettings,
    redeemRupeePerPoint: round2(Number(loyaltySettings?.redeemRupeePerPoint ?? 1))
  };
}

async function updateSettings(storefront = 'ecomm', patch = {}, adminUserId = null) {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  await getSettings(sf);

  const $set = {};
  if (patch.enabled !== undefined) $set.enabled = Boolean(patch.enabled);

  if (patch.discountType !== undefined) {
    if (!['percentage', 'fixed'].includes(patch.discountType)) {
      throw createServiceError(400, 'INVALID_DISCOUNT_TYPE', 'discountType must be percentage or fixed');
    }
    $set.discountType = patch.discountType;
  }

  if (patch.discountValue !== undefined) {
    const v = Number(patch.discountValue);
    if (!Number.isFinite(v) || v < 0) {
      throw createServiceError(400, 'INVALID_DISCOUNT_VALUE', 'discountValue must be >= 0');
    }
    if (($set.discountType || patch.discountType) === 'percentage' && v > 100) {
      throw createServiceError(400, 'INVALID_DISCOUNT_VALUE', 'Percentage discountValue cannot exceed 100');
    }
    $set.discountValue = round2(v);
  }

  if (patch.maxDiscountAmount !== undefined) {
    if (patch.maxDiscountAmount === null || patch.maxDiscountAmount === '' || Number(patch.maxDiscountAmount) === 0) {
      $set.maxDiscountAmount = null;
    } else {
      const v = Number(patch.maxDiscountAmount);
      if (!Number.isFinite(v) || v < 0) {
        throw createServiceError(400, 'INVALID_MAX_DISCOUNT', 'maxDiscountAmount must be null or >= 0');
      }
      $set.maxDiscountAmount = round2(v);
    }
  }

  if (patch.minOrderValue !== undefined) {
    const v = Number(patch.minOrderValue);
    if (!Number.isFinite(v) || v < 0) {
      throw createServiceError(400, 'INVALID_MIN_ORDER_VALUE', 'minOrderValue must be >= 0');
    }
    $set.minOrderValue = round2(v);
  }

  if (patch.rewardPoints !== undefined) {
    const v = Math.floor(Number(patch.rewardPoints));
    if (!Number.isFinite(v) || v < 0) {
      throw createServiceError(400, 'INVALID_REWARD_POINTS', 'rewardPoints must be >= 0');
    }
    $set.rewardPoints = v;
  }

  if (adminUserId) {
    $set.updatedBy = adminUserId;
  }

  const updated = await ReferralSettings.findOneAndUpdate(
    { storefront: sf },
    { $set },
    { new: true, upsert: true, runValidators: true }
  ).lean();

  // Sync shared redeemRupeePerPoint into LoyaltyPointsSettings if provided
  let loyaltySettings;
  if (patch.redeemRupeePerPoint !== undefined) {
    loyaltySettings = await loyaltyPointsService.updateSettings(
      sf,
      { redeemRupeePerPoint: patch.redeemRupeePerPoint },
      adminUserId
    );
  } else {
    loyaltySettings = await loyaltyPointsService.getSettings(sf);
  }

  return {
    ...updated,
    redeemRupeePerPoint: round2(Number(loyaltySettings?.redeemRupeePerPoint ?? 1))
  };
}

/**
 * Atomically generates a unique `RF-001` style referral code once per user per storefront.
 * Race-safe under concurrent calls for the same user.
 */
async function getOrGenerateCodeForUser({ userId, storefront = 'ecomm' }) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    throw createServiceError(401, 'UNAUTHORIZED', 'Login required to generate a referral code');
  }
  const sf = loyaltyPointsService.normalizeStorefront(storefront);

  const existing = await ReferralCode.findOne({ storefront: sf, ownerUserId: userId }).lean();
  if (existing) {
    return { codeDoc: existing, created: false };
  }

  const settings = await getSettings(sf);
  if (!settings.enabled) {
    throw createServiceError(400, 'REFERRAL_PROGRAM_DISABLED', 'Referral program is currently disabled');
  }

  // Atomic counter increment
  const counter = await ReferralCounter.findOneAndUpdate(
    { storefront: sf },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  ).lean();

  const seq = Number(counter.seq);
  const code = formatReferralCode(seq);

  try {
    const created = await ReferralCode.create({
      storefront: sf,
      code,
      seq,
      ownerUserId: userId,
      generatedAt: new Date()
    });
    return { codeDoc: created.toObject(), created: true };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const winner = await ReferralCode.findOne({ storefront: sf, ownerUserId: userId }).lean();
      if (winner) return { codeDoc: winner, created: false };
    }
    throw err;
  }
}

/**
 * Validates a referral code and computes discount for a logged-in customer.
 */
async function quoteDiscount({
  code,
  userId,
  storefront = 'ecomm',
  subtotal = 0,
  session = null
}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    throw createServiceError(401, 'LOGIN_REQUIRED', 'Please log in to apply a referral code');
  }

  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  const normalizedCode = normalizeReferralCode(code);

  if (!normalizedCode || !isReferralCodeFormat(normalizedCode)) {
    throw createServiceError(400, 'REFERRAL_INVALID_FORMAT', 'Invalid referral code format (expected RF-001)');
  }

  const settings = await getSettings(sf, { session });
  if (!settings.enabled) {
    throw createServiceError(400, 'REFERRAL_PROGRAM_DISABLED', 'Referral program is currently disabled');
  }

  let codeQ = ReferralCode.findOne({ storefront: sf, code: normalizedCode });
  if (session) codeQ = codeQ.session(session);
  const codeDoc = await codeQ.lean();

  if (!codeDoc) {
    throw createServiceError(404, 'REFERRAL_NOT_FOUND', 'Referral code not found');
  }

  // Self-referral blocked
  if (String(codeDoc.ownerUserId) === String(userId)) {
    throw createServiceError(400, 'REFERRAL_OWN_CODE', 'You cannot use your own referral code');
  }

  // One-time per referee (reserved, completed, or clawed_back blocks reuse; voided allows retry)
  let usedQ = ReferralRedemption.findOne({
    storefront: sf,
    refereeUserId: userId,
    status: { $in: ['reserved', 'completed', 'clawed_back'] }
  }).select('_id orderId status');
  if (session) usedQ = usedQ.session(session);
  const alreadyUsed = await usedQ.lean();

  if (alreadyUsed) {
    throw createServiceError(
      400,
      'REFERRAL_ALREADY_USED',
      'You have already used a referral code on a previous order'
    );
  }

  const effectiveSubtotal = round2(Number(subtotal) || 0);
  const minOrderValue = round2(Number(settings.minOrderValue || 0));
  if (effectiveSubtotal < minOrderValue) {
    const shortfallInr = round2(Math.max(0, minOrderValue - effectiveSubtotal));
    throw createServiceError(
      400,
      'REFERRAL_MIN_ORDER_NOT_MET',
      `Minimum order value of ₹${minOrderValue} required to use this referral code`,
      { minOrderValue, subtotal: effectiveSubtotal, shortfallInr }
    );
  }

  const discountType = settings.discountType === 'fixed' ? 'fixed' : 'percentage';
  const discountValue = round2(Number(settings.discountValue || 0));
  const maxDiscountAmount =
    settings.maxDiscountAmount != null && Number(settings.maxDiscountAmount) > 0
      ? round2(Number(settings.maxDiscountAmount))
      : null;

  let discount = 0;
  if (discountType === 'fixed') {
    discount = Math.min(effectiveSubtotal, discountValue);
  } else {
    discount = round2((effectiveSubtotal * discountValue) / 100);
    if (maxDiscountAmount != null) {
      discount = Math.min(discount, maxDiscountAmount);
    }
    discount = Math.min(discount, effectiveSubtotal);
  }
  discount = round2(Math.max(0, discount));

  const rewardPoints = Math.max(0, Math.floor(Number(settings.rewardPoints || 0)));

  return {
    valid: true,
    kind: 'referral',
    code: codeDoc.code,
    referralCodeId: codeDoc._id,
    ownerUserId: codeDoc.ownerUserId,
    discount,
    discountType,
    discountValue,
    maxDiscountAmount,
    minOrderValue,
    rewardPoints,
    message: discount > 0 ? `Referral code ${codeDoc.code} applied! You save ₹${discount}.` : `Referral code ${codeDoc.code} applied.`
  };
}

// ==================== ORDER LIFECYCLE OPERATIONS ====================

async function reserveRedemptionForOrder(order, appliedReferral, { session = null } = {}) {
  if (!order || !appliedReferral || !appliedReferral.code || !appliedReferral.referralCodeId) {
    return { skipped: true, reason: 'no_referral_applied' };
  }
  const sf = loyaltyPointsService.normalizeStorefront(order.storefront || 'ecomm');
  const isCod = String(order.paymentInfo?.method || '').toLowerCase() === 'cod';

  try {
    const created = await ReferralRedemption.create(
      [
        {
          storefront: sf,
          code: normalizeReferralCode(appliedReferral.code),
          referralCodeId: appliedReferral.referralCodeId,
          ownerUserId: appliedReferral.ownerUserId,
          refereeUserId: order.userId,
          orderId: order.orderId,
          orderMongoId: order._id,
          discountInr: round2(Number(appliedReferral.discountInr || 0)),
          discountType: appliedReferral.discountType === 'fixed' ? 'fixed' : 'percentage',
          discountValue: round2(Number(appliedReferral.discountValue || 0)),
          rewardPoints: Math.max(0, Math.floor(Number(appliedReferral.rewardPoints || 0))),
          rewardCredited: false,
          lastSyncReason: isCod ? 'awaiting_cod_delivery' : 'awaiting_payment',
          lastSyncedAt: new Date(),
          status: 'reserved'
        }
      ],
      session ? { session } : undefined
    );
    return { skipped: false, redemption: created[0].toObject() };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      // Distinguish same-order replay vs referee already used another order concurrently
      let byOrderQ = ReferralRedemption.findOne({ orderId: order.orderId });
      if (session) byOrderQ = byOrderQ.session(session);
      const existingForOrder = await byOrderQ.lean();
      if (existingForOrder) {
        return { skipped: true, duplicate: true, redemption: existingForOrder };
      }
      throw createServiceError(
        409,
        'REFERRAL_ALREADY_USED',
        'You have already used a referral code on another order'
      );
    }
    throw err;
  }
}

async function creditReferrerRewardForOrder(order, { session = null, trigger = 'payment_captured' } = {}) {
  if (!order || !order.orderId) return { skipped: true, reason: 'invalid_order' };

  let q = ReferralRedemption.findOne({ orderId: order.orderId });
  if (session) q = q.session(session);
  const redemption = await q;

  if (!redemption) {
    return { skipped: true, reason: 'no_redemption_record' };
  }
  if (redemption.status === 'completed' && redemption.rewardCredited) {
    return { skipped: true, reason: 'already_completed', redemption };
  }
  if (redemption.status === 'voided' || redemption.status === 'clawed_back') {
    return { skipped: true, reason: `redemption_${redemption.status}`, redemption };
  }

  const sf = loyaltyPointsService.normalizeStorefront(redemption.storefront || order.storefront || 'ecomm');
  const rewardPoints = Math.max(0, Math.floor(Number(redemption.rewardPoints || 0)));

  if (rewardPoints <= 0) {
    redemption.status = 'completed';
    redemption.rewardCredited = false;
    redemption.rewardSkipReason = 'zero_reward_points';
    redemption.lastSyncReason = trigger;
    redemption.lastSyncedAt = new Date();
    redemption.completedAt = new Date();
    await redemption.save(session ? { session } : undefined);
    return { skipped: true, reason: 'zero_reward_points', redemption };
  }

  const loyaltySettings = await loyaltyPointsService.getSettings(sf, { session });
  const expiryDays = Math.max(0, Math.floor(Number(loyaltySettings.expiryDays || 0)));
  const expiresAt = expiryDays > 0 ? new Date(Date.now() + expiryDays * 86400000) : null;

  const ledgerRes = await loyaltyPointsService.applyLedgerDelta({
    userId: redemption.ownerUserId,
    storefront: sf,
    type: 'referral_reward',
    points: rewardPoints,
    orderId: order.orderId,
    orderMongoId: order._id,
    idempotencyKey: `referral_reward:${order.orderId}`,
    rupeeValue: round2(rewardPoints * Number(loyaltySettings.redeemRupeePerPoint || 0)),
    expiresAt,
    meta: {
      trigger,
      referralCode: redemption.code,
      redemptionId: String(redemption._id)
    },
    note: `Referral reward (+${rewardPoints} pts) for code ${redemption.code}`,
    session
  });

  redemption.status = 'completed';
  redemption.rewardCredited = true;
  redemption.rewardSkipReason = null;
  redemption.lastSyncReason = trigger;
  redemption.lastSyncedAt = new Date();
  redemption.completedAt = redemption.completedAt || new Date();
  redemption.rewardLedgerId = ledgerRes.ledger?._id || redemption.rewardLedgerId || null;
  await redemption.save(session ? { session } : undefined);

  return { skipped: false, redemption, ledgerRes };
}

async function voidRedemptionForOrder(order, { session = null, reason = 'order_cancelled' } = {}) {
  if (!order || !order.orderId) return { skipped: true, reason: 'invalid_order' };

  let q = ReferralRedemption.findOne({ orderId: order.orderId });
  if (session) q = q.session(session);
  const redemption = await q;

  if (!redemption) return { skipped: true, reason: 'no_redemption_record' };
  if (redemption.status === 'voided') return { skipped: true, reason: 'already_voided', redemption };

  // If reward was already credited (e.g. paid order cancelled later), clawback instead of voiding
  if (redemption.status === 'completed') {
    return clawbackReferrerRewardForOrder(order, { session, reason });
  }
  if (redemption.status === 'clawed_back') {
    return { skipped: true, reason: 'already_clawed_back', redemption };
  }

  redemption.status = 'voided';
  redemption.voidedAt = new Date();
  redemption.lastSyncReason = reason;
  redemption.lastSyncedAt = new Date();
  await redemption.save(session ? { session } : undefined);

  return { skipped: false, redemption };
}

async function clawbackReferrerRewardForOrder(order, { session = null, reason = 'rto_or_refund' } = {}) {
  if (!order || !order.orderId) return { skipped: true, reason: 'invalid_order' };

  let q = ReferralRedemption.findOne({ orderId: order.orderId });
  if (session) q = q.session(session);
  const redemption = await q;

  if (!redemption) return { skipped: true, reason: 'no_redemption_record' };
  if (redemption.status === 'clawed_back') return { skipped: true, reason: 'already_clawed_back', redemption };
  if (redemption.status === 'voided') return { skipped: true, reason: 'already_voided', redemption };

  // If still reserved (never credited, e.g. COD order went RTO before delivery), just void it
  if (redemption.status === 'reserved' || !redemption.rewardCredited) {
    redemption.status = 'voided';
    redemption.voidedAt = new Date();
    redemption.lastSyncReason = reason;
    redemption.lastSyncedAt = new Date();
    await redemption.save(session ? { session } : undefined);
    return { skipped: false, voidedInstead: true, redemption };
  }

  const sf = loyaltyPointsService.normalizeStorefront(redemption.storefront || order.storefront || 'ecomm');
  const rewardPoints = Math.max(0, Math.floor(Number(redemption.rewardPoints || 0)));

  let ledgerRes = null;
  if (rewardPoints > 0) {
    ledgerRes = await loyaltyPointsService.applyLedgerDelta({
      userId: redemption.ownerUserId,
      storefront: sf,
      type: 'referral_clawback',
      points: -rewardPoints,
      orderId: order.orderId,
      orderMongoId: order._id,
      idempotencyKey: `referral_clawback:${order.orderId}`,
      meta: {
        reason,
        referralCode: redemption.code,
        redemptionId: String(redemption._id)
      },
      note: `Referral reward clawback (-${rewardPoints} pts) for code ${redemption.code}`,
      session,
      clampNegative: true
    });
  }

  redemption.status = 'clawed_back';
  redemption.clawedBackAt = new Date();
  redemption.lastSyncReason = reason;
  redemption.lastSyncedAt = new Date();
  redemption.clawbackLedgerId = ledgerRes?.ledger?._id || redemption.clawbackLedgerId || null;
  await redemption.save(session ? { session } : undefined);

  return { skipped: false, redemption, ledgerRes };
}

/**
 * Customer referral dashboard payload (`GET /api/referral/me` & `POST /api/referral/generate`).
 * Strips referee `orderId` from `referral_reward` / `referral_clawback` ledger rows for privacy.
 */
async function getCustomerReferralSummary({ userId, storefront = 'ecomm' }) {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);

  await loyaltyPointsService.ensureUserPointsBalanceSynced(userId);

  const [refSettings, loyaltySettings, userDoc, codeDoc, redemptions, rawLedger, usedAsReferee] =
    await Promise.all([
      getSettings(sf),
      loyaltyPointsService.getSettings(sf),
      User.findById(userId).select('loyalty').lean(),
      ReferralCode.findOne({ storefront: sf, ownerUserId: userId }).lean(),
      ReferralRedemption.find({ storefront: sf, ownerUserId: userId })
        .sort({ createdAt: -1 })
        .limit(50)
        .select(
          'code status rewardPoints rewardCredited discountInr orderId createdAt completedAt voidedAt clawedBackAt refereeUserId'
        )
        .populate('refereeUserId', 'name')
        .lean(),
      LoyaltyPointLedger.find({ userId })
        .sort({ createdAt: -1 })
        .limit(20)
        .lean(),
      ReferralRedemption.exists({
        storefront: sf,
        refereeUserId: userId,
        status: { $in: ['reserved', 'completed', 'clawed_back'] }
      })
    ]);

  const balance = Math.max(0, Math.floor(Number(userDoc?.loyalty?.pointsBalance || 0)));
  const lifetimeEarned = Math.max(0, Math.floor(Number(userDoc?.loyalty?.pointsLifetimeEarned || 0)));
  const lifetimeRedeemed = Math.max(0, Math.floor(Number(userDoc?.loyalty?.pointsLifetimeRedeemed || 0)));
  const redeemRate = round2(Number(loyaltySettings?.redeemRupeePerPoint ?? 1));

  let completedUses = 0;
  let pendingUses = 0;
  let pointsAwarded = 0;
  const refereeNameByRedemptionId = new Map();
  const refereeNameByOrderId = new Map();

  for (const r of redemptions) {
    const refereeName =
      typeof r.refereeUserId?.name === 'string' && r.refereeUserId.name.trim()
        ? r.refereeUserId.name.trim()
        : null;
    if (refereeName) {
      refereeNameByRedemptionId.set(String(r._id), refereeName);
      if (r.orderId) refereeNameByOrderId.set(String(r.orderId), refereeName);
    }
    if (r.status === 'completed') {
      completedUses += 1;
      if (r.rewardCredited) pointsAwarded += Math.max(0, Math.floor(Number(r.rewardPoints || 0)));
    } else if (r.status === 'reserved') {
      pendingUses += 1;
    }
  }

  // Privacy: hide referee's orderId on referral_reward / referral_clawback ledger entries
  const ledger = rawLedger.map((row) => {
    const isReferralEntry = row.type === 'referral_reward' || row.type === 'referral_clawback';
    let refereeName = null;
    if (isReferralEntry) {
      const rid = row.meta?.redemptionId ? String(row.meta.redemptionId) : null;
      refereeName =
        (rid && refereeNameByRedemptionId.get(rid)) ||
        (row.orderId && refereeNameByOrderId.get(String(row.orderId))) ||
        null;
    }
    return {
      _id: row._id,
      type: row.type,
      points: row.points,
      balanceAfter: row.balanceAfter,
      orderId: isReferralEntry ? null : row.orderId,
      rupeeValue: row.rupeeValue,
      expiresAt: row.expiresAt,
      note: row.note,
      refereeName,
      createdAt: row.createdAt
    };
  });

  const activity = redemptions.map((r) => {
    const refereeName =
      typeof r.refereeUserId?.name === 'string' && r.refereeUserId.name.trim()
        ? r.refereeUserId.name.trim()
        : null;
    return {
      _id: r._id,
      code: r.code,
      status: r.status,
      rewardPoints: r.rewardPoints,
      rewardCredited: Boolean(r.rewardCredited),
      refereeName,
      createdAt: r.createdAt,
      completedAt: r.completedAt,
      voidedAt: r.voidedAt,
      clawedBackAt: r.clawedBackAt
    };
  });

  const referralCode = codeDoc ? codeDoc.code : null;

  return {
    settings: formatPublicSettings(refSettings),
    /** Canonical referral code field (prefer this over legacy `code`). */
    referralCode,
    /** @deprecated Prefer `referralCode` — kept for older clients. */
    code: referralCode,
    codeGeneratedAt: codeDoc ? codeDoc.generatedAt || codeDoc.createdAt : null,
    stats: {
      completedUses,
      pendingUses,
      pointsAwarded,
      pointsUsed: lifetimeRedeemed
    },
    wallet: {
      balance,
      lifetimeEarned,
      lifetimeRedeemed,
      approxInr: round2(balance * redeemRate),
      redeemRupeePerPoint: redeemRate,
      loyaltyEnabled: Boolean(loyaltySettings?.enabled),
      canRedeem: balance > 0 && redeemRate > 0
    },
    activity,
    ledger,
    alreadyUsedAsReferee: Boolean(usedAsReferee)
  };
}

module.exports = {
  REFERRAL_CODE_REGEX,
  isReferralCodeFormat,
  normalizeReferralCode,
  formatReferralCode,
  getSettings,
  getPublicSettings,
  getAdminSettings,
  formatPublicSettings,
  updateSettings,
  getOrGenerateCodeForUser,
  quoteDiscount,
  reserveRedemptionForOrder,
  creditReferrerRewardForOrder,
  voidRedemptionForOrder,
  clawbackReferrerRewardForOrder,
  getCustomerReferralSummary
};
