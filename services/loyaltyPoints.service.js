const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const LoyaltyPointsSettings = require('../models/LoyaltyPointsSettings');
const LoyaltyEarnRule = require('../models/LoyaltyEarnRule');
const LoyaltyPointLedger = require('../models/LoyaltyPointLedger');
const logger = require('../utils/logger');

const VALID_STOREFRONTS = new Set(['ecomm', 'wholesale']);
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function normalizeStorefront(storefront) {
  const sf = String(storefront || 'ecomm').trim().toLowerCase();
  return VALID_STOREFRONTS.has(sf) ? sf : 'ecomm';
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

/**
 * Fetch or lazily create storefront singleton settings.
 * Race-safe under concurrent first-hit requests.
 */
async function getSettings(storefront = 'ecomm', { session = null } = {}) {
  const sf = normalizeStorefront(storefront);
  let q = LoyaltyPointsSettings.findOne({ storefront: sf });
  if (session) q = q.session(session);
  let doc = await q.lean();
  if (doc) return doc;

  try {
    const created = await LoyaltyPointsSettings.create(
      [{ storefront: sf }],
      session ? { session } : undefined
    );
    return created[0].toObject();
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      let retryQ = LoyaltyPointsSettings.findOne({ storefront: sf });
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
    earnPointsPerRupee: Number(settings.earnPointsPerRupee ?? 1),
    redeemRupeePerPoint: round2(Number(settings.redeemRupeePerPoint ?? 1)),
    minOrderSubtotalToEarn: round2(Number(settings.minOrderSubtotalToEarn ?? 0)),
    minOrderSubtotalToRedeem: round2(Number(settings.minOrderSubtotalToRedeem ?? 0)),
    minRedeemPoints: Math.max(0, Math.floor(Number(settings.minRedeemPoints ?? 1))),
    maxRedeemPercentOfPayable: Number(settings.maxRedeemPercentOfPayable ?? 50),
    maxRedeemPointsPerOrder:
      settings.maxRedeemPointsPerOrder != null && Number(settings.maxRedeemPointsPerOrder) > 0
        ? Math.floor(Number(settings.maxRedeemPointsPerOrder))
        : null,
    expiryDays: Math.max(0, Math.floor(Number(settings.expiryDays ?? 365))),
    earnOnShipping: Boolean(settings.earnOnShipping),
    earnOnTax: Boolean(settings.earnOnTax),
    stackWithCoupon: settings.stackWithCoupon !== false,
    termsHtml: String(settings.termsHtml || '')
  };
}

async function getPublicSettings(storefront = 'ecomm') {
  const settings = await getSettings(storefront);
  return formatPublicSettings(settings);
}

async function updateSettings(storefront = 'ecomm', patch = {}, adminUserId = null) {
  const sf = normalizeStorefront(storefront);
  await getSettings(sf);

  const $set = {};
  if (patch.enabled !== undefined) $set.enabled = Boolean(patch.enabled);

  if (patch.earnPointsPerRupee !== undefined) {
    const v = Number(patch.earnPointsPerRupee);
    if (!Number.isFinite(v) || v < 0) {
      throw createServiceError(400, 'INVALID_EARN_RATE', 'earnPointsPerRupee must be a non-negative number');
    }
    $set.earnPointsPerRupee = round2(v);
  }

  if (patch.redeemRupeePerPoint !== undefined) {
    const v = Number(patch.redeemRupeePerPoint);
    if (!Number.isFinite(v) || v < 0) {
      throw createServiceError(400, 'INVALID_REDEEM_RATE', 'redeemRupeePerPoint must be a non-negative number');
    }
    $set.redeemRupeePerPoint = round2(v);
  }

  if (patch.minOrderSubtotalToEarn !== undefined) {
    const v = Number(patch.minOrderSubtotalToEarn);
    if (!Number.isFinite(v) || v < 0) {
      throw createServiceError(400, 'INVALID_MIN_SUBTOTAL_EARN', 'minOrderSubtotalToEarn must be >= 0');
    }
    $set.minOrderSubtotalToEarn = round2(v);
  }

  if (patch.minOrderSubtotalToRedeem !== undefined) {
    const v = Number(patch.minOrderSubtotalToRedeem);
    if (!Number.isFinite(v) || v < 0) {
      throw createServiceError(400, 'INVALID_MIN_SUBTOTAL_REDEEM', 'minOrderSubtotalToRedeem must be >= 0');
    }
    $set.minOrderSubtotalToRedeem = round2(v);
  }

  if (patch.minRedeemPoints !== undefined) {
    const v = Math.floor(Number(patch.minRedeemPoints));
    if (!Number.isFinite(v) || v < 0) {
      throw createServiceError(400, 'INVALID_MIN_REDEEM_POINTS', 'minRedeemPoints must be >= 0');
    }
    $set.minRedeemPoints = v;
  }

  if (patch.maxRedeemPercentOfPayable !== undefined) {
    const v = Number(patch.maxRedeemPercentOfPayable);
    if (!Number.isFinite(v) || v < 0 || v > 100) {
      throw createServiceError(400, 'INVALID_MAX_REDEEM_PERCENT', 'maxRedeemPercentOfPayable must be between 0 and 100');
    }
    $set.maxRedeemPercentOfPayable = round2(v);
  }

  if (patch.maxRedeemPointsPerOrder !== undefined) {
    if (patch.maxRedeemPointsPerOrder === null || patch.maxRedeemPointsPerOrder === '' || Number(patch.maxRedeemPointsPerOrder) === 0) {
      $set.maxRedeemPointsPerOrder = null;
    } else {
      const v = Math.floor(Number(patch.maxRedeemPointsPerOrder));
      if (!Number.isFinite(v) || v < 0) {
        throw createServiceError(400, 'INVALID_MAX_REDEEM_POINTS', 'maxRedeemPointsPerOrder must be null or >= 0');
      }
      $set.maxRedeemPointsPerOrder = v;
    }
  }

  if (patch.expiryDays !== undefined) {
    const v = Math.floor(Number(patch.expiryDays));
    if (!Number.isFinite(v) || v < 0) {
      throw createServiceError(400, 'INVALID_EXPIRY_DAYS', 'expiryDays must be >= 0');
    }
    $set.expiryDays = v;
  }

  if (patch.earnOnShipping !== undefined) $set.earnOnShipping = Boolean(patch.earnOnShipping);
  if (patch.earnOnTax !== undefined) $set.earnOnTax = Boolean(patch.earnOnTax);
  if (patch.stackWithCoupon !== undefined) $set.stackWithCoupon = Boolean(patch.stackWithCoupon);

  if (patch.termsHtml !== undefined) {
    const html = String(patch.termsHtml ?? '');
    if (html.length > 5000) {
      throw createServiceError(400, 'TERMS_TOO_LONG', 'termsHtml cannot exceed 5000 characters');
    }
    $set.termsHtml = html;
  }

  if (adminUserId) {
    $set.updatedBy = adminUserId;
  }

  const updated = await LoyaltyPointsSettings.findOneAndUpdate(
    { storefront: sf },
    { $set },
    { new: true, upsert: true, runValidators: true }
  ).lean();

  return updated;
}

/**
 * Exact Loyalty Redeem Quote computation.
 * Even when settings.enabled === false (earning OFF), customers with balancePoints > 0
 * are allowed to redeem as long as redeemRupeePerPoint > 0.
 */
function computeRedeemQuote({
  settings,
  balancePoints = 0,
  itemsSubtotal = 0,
  deliveryCharges = 0,
  tax = 0,
  couponOrReferralDiscount = 0,
  pointsRequested = null
}) {
  const s = settings || {};
  const balance = Math.max(0, Math.floor(Number(balancePoints) || 0));
  const subtotal = Math.max(0, round2(Number(itemsSubtotal) || 0));
  const delivery = Math.max(0, round2(Number(deliveryCharges) || 0));
  const taxInr = Math.max(0, round2(Number(tax) || 0));
  const promoDiscount = Math.max(0, round2(Number(couponOrReferralDiscount) || 0));
  const redeemRate = round2(Number(s.redeemRupeePerPoint ?? 0));
  const minSubtotal = round2(Number(s.minOrderSubtotalToRedeem ?? 0));
  const minRedeemPoints = Math.max(0, Math.floor(Number(s.minRedeemPoints ?? 1)));
  const maxPct = Math.min(100, Math.max(0, Number(s.maxRedeemPercentOfPayable ?? 50)));
  const maxCapRaw = s.maxRedeemPointsPerOrder != null ? Math.floor(Number(s.maxRedeemPointsPerOrder)) : null;
  const maxCap = maxCapRaw && maxCapRaw > 0 ? maxCapRaw : null;
  const stackWithCoupon = s.stackWithCoupon !== false;
  const preLoyaltyPayable = Math.max(0, round2(subtotal + delivery + taxInr - promoDiscount));

  const blocked = (reason) => ({
    eligible: false,
    reason,
    balancePoints: balance,
    redeemRupeePerPoint: redeemRate,
    preLoyaltyPayable,
    maxRedeemablePoints: 0,
    maxRedeemableInr: 0,
    pointsRequested: pointsRequested != null ? Math.max(0, Math.floor(Number(pointsRequested) || 0)) : 0,
    pointsApplied: 0,
    loyaltyDiscount: 0,
    finalPayable: preLoyaltyPayable
  });

  // 1. Allowed if settings.enabled === true OR balancePoints > 0
  if (!s.enabled && balance <= 0) {
    return blocked('program_disabled');
  }

  // 2. Require redeemRupeePerPoint > 0
  if (!Number.isFinite(redeemRate) || redeemRate <= 0) {
    return blocked('invalid_redeem_rate');
  }

  // 3. Stack with coupon/referral rule
  if (!stackWithCoupon && promoDiscount > 0) {
    return blocked('coupon_no_stack');
  }

  // 4. Min order subtotal to redeem
  if (subtotal < minSubtotal) {
    return blocked('min_subtotal');
  }

  if (balance <= 0 || preLoyaltyPayable <= 0) {
    return blocked(balance <= 0 ? 'insufficient_balance' : 'zero_payable');
  }

  // 5-9. Caps
  const maxByPercentInr = round2((preLoyaltyPayable * maxPct) / 100);
  let maxByPoints = Math.floor(maxByPercentInr / redeemRate);
  if (maxCap != null && maxCap > 0) {
    maxByPoints = Math.min(maxByPoints, maxCap);
  }
  const maxRedeemablePoints = Math.max(0, Math.min(balance, maxByPoints));
  const maxRedeemableInr = Math.min(preLoyaltyPayable, round2(maxRedeemablePoints * redeemRate));

  if (maxRedeemablePoints <= 0 || maxRedeemablePoints < minRedeemPoints) {
    return {
      ...blocked('below_min_redeem'),
      maxRedeemablePoints,
      maxRedeemableInr
    };
  }

  // Preview mode (no specific points requested)
  if (pointsRequested == null || Number(pointsRequested) <= 0) {
    return {
      eligible: true,
      reason: null,
      balancePoints: balance,
      redeemRupeePerPoint: redeemRate,
      preLoyaltyPayable,
      maxRedeemablePoints,
      maxRedeemableInr,
      pointsRequested: 0,
      pointsApplied: 0,
      loyaltyDiscount: 0,
      finalPayable: preLoyaltyPayable
    };
  }

  // 10-12. Apply requested points
  const reqPts = Math.floor(Number(pointsRequested));
  if (!Number.isFinite(reqPts) || reqPts < minRedeemPoints) {
    return {
      ...blocked('below_min_redeem'),
      maxRedeemablePoints,
      maxRedeemableInr,
      pointsRequested: Number.isFinite(reqPts) ? Math.max(0, reqPts) : 0
    };
  }

  const pointsApplied = Math.min(reqPts, maxRedeemablePoints);
  if (pointsApplied < minRedeemPoints) {
    return {
      ...blocked('below_min_redeem'),
      maxRedeemablePoints,
      maxRedeemableInr,
      pointsRequested: reqPts
    };
  }

  const loyaltyDiscount = Math.min(preLoyaltyPayable, round2(pointsApplied * redeemRate));
  const finalPayable = Math.max(0, round2(preLoyaltyPayable - loyaltyDiscount));

  return {
    eligible: true,
    reason: null,
    balancePoints: balance,
    redeemRupeePerPoint: redeemRate,
    preLoyaltyPayable,
    maxRedeemablePoints,
    maxRedeemableInr,
    pointsRequested: reqPts,
    pointsApplied,
    loyaltyDiscount,
    finalPayable
  };
}

/**
 * Exact Loyalty Earn Calculation for an Order.
 */
function computeEarnPointsForOrder(order, settings) {
  if (!order || !settings) {
    return { points: 0, expiresAt: null, base: 0, reason: 'missing_context' };
  }
  if (!settings.enabled) {
    return { points: 0, expiresAt: null, base: 0, reason: 'program_disabled' };
  }
  const rate = Number(settings.earnPointsPerRupee || 0);
  if (!Number.isFinite(rate) || rate <= 0) {
    return { points: 0, expiresAt: null, base: 0, reason: 'zero_earn_rate' };
  }

  const subtotal = Number(order.subtotal || 0);
  const minSubtotal = Number(settings.minOrderSubtotalToEarn || 0);
  if (subtotal < minSubtotal) {
    return { points: 0, expiresAt: null, base: 0, reason: 'min_subtotal' };
  }

  // Actual cash payable after coupon/referral + loyalty discount
  let base = Number(order.totalAmount || 0);
  if (!settings.earnOnShipping) {
    base -= Number(order.deliveryCharges || 0);
  }
  if (!settings.earnOnTax) {
    base -= Number(order.tax || 0);
  }

  const safeBase = round2(Math.max(0, base));
  const points = Math.floor(safeBase * rate);
  const expiryDays = Math.max(0, Math.floor(Number(settings.expiryDays || 0)));
  const expiresAt = expiryDays > 0 ? new Date(Date.now() + expiryDays * 86400000) : null;

  return {
    points,
    expiresAt,
    base: safeBase,
    reason: points > 0 ? null : 'zero_points'
  };
}

/**
 * Atomic & idempotent ledger movement + User.loyalty cache sync.
 *
 * Guarantees:
 * - Duplicate `{ userId, idempotencyKey }` NEVER double-credits or double-debits.
 * - Negative deltas NEVER push `User.loyalty.pointsBalance` below 0.
 * - Works both inside and outside a Mongoose transaction (`session`).
 */
async function applyLedgerDelta({
  userId,
  storefront = 'ecomm',
  type,
  points,
  orderId = null,
  orderMongoId = null,
  idempotencyKey,
  rupeeValue = 0,
  expiresAt = null,
  meta = {},
  createdBy = null,
  note = '',
  session = null,
  clampNegative = false
}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    throw createServiceError(400, 'INVALID_USER_ID', 'Valid userId is required');
  }
  const key = String(idempotencyKey || '').trim();
  if (!key) {
    throw createServiceError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey is required');
  }
  if (!LoyaltyPointLedger.LEDGER_TYPES.includes(type)) {
    throw createServiceError(400, 'INVALID_LEDGER_TYPE', `Invalid ledger type: ${type}`);
  }

  const requestedPoints = Math.trunc(Number(points));
  if (!Number.isFinite(requestedPoints) || requestedPoints === 0) {
    return { skipped: true, reason: 'zero_points', ledger: null };
  }

  const sf = normalizeStorefront(storefront);

  // Fast-path idempotency check
  let existingQ = LoyaltyPointLedger.findOne({ userId, idempotencyKey: key });
  if (session) existingQ = existingQ.session(session);
  const existingLedger = await existingQ.lean();
  if (existingLedger) {
    return {
      skipped: true,
      duplicate: true,
      ledger: existingLedger,
      balanceAfter: existingLedger.balanceAfter
    };
  }

  // Load current user loyalty state
  let userQ = User.findById(userId).select('loyalty');
  if (session) userQ = userQ.session(session);
  const userDoc = await userQ.lean();
  if (!userDoc) {
    throw createServiceError(404, 'USER_NOT_FOUND', 'User not found');
  }

  const currentBalance = Math.max(0, Math.floor(Number(userDoc.loyalty?.pointsBalance || 0)));
  const currentLifetimeRedeemed = Math.max(0, Math.floor(Number(userDoc.loyalty?.pointsLifetimeRedeemed || 0)));

  let effectiveDelta = requestedPoints;
  if (effectiveDelta < 0) {
    const debitAbs = Math.abs(effectiveDelta);
    if (clampNegative) {
      const clamped = Math.min(debitAbs, currentBalance);
      if (clamped <= 0) {
        return {
          skipped: true,
          reason: 'zero_balance_to_clawback',
          ledger: null,
          balanceAfter: currentBalance
        };
      }
      effectiveDelta = -clamped;
    } else if (currentBalance < debitAbs) {
      throw createServiceError(
        400,
        'INSUFFICIENT_LOYALTY_POINTS',
        `Insufficient loyalty points balance (available: ${currentBalance}, required: ${debitAbs})`,
        { available: currentBalance, required: debitAbs }
      );
    }
  }

  const incPatch = {
    'loyalty.pointsBalance': effectiveDelta
  };
  if (type === 'earn' || type === 'referral_reward') {
    incPatch['loyalty.pointsLifetimeEarned'] = Math.max(0, effectiveDelta);
  } else if (type === 'redeem') {
    incPatch['loyalty.pointsLifetimeRedeemed'] = Math.abs(effectiveDelta);
  } else if (type === 'redeem_restore') {
    // Safely decrement lifetime redeemed without going below 0
    const decRedeemed = Math.min(currentLifetimeRedeemed, Math.max(0, effectiveDelta));
    if (decRedeemed > 0) {
      incPatch['loyalty.pointsLifetimeRedeemed'] = -decRedeemed;
    }
  }

  const userFilter = { _id: userId };
  if (effectiveDelta < 0) {
    userFilter['loyalty.pointsBalance'] = { $gte: Math.abs(effectiveDelta) };
  }

  const updatedUser = await User.findOneAndUpdate(
    userFilter,
    { $inc: incPatch },
    {
      new: true,
      select: 'loyalty',
      ...(session ? { session } : {})
    }
  ).lean();

  if (!updatedUser) {
    if (effectiveDelta < 0 && clampNegative) {
      // Concurrent spend reduced balance — retry once with fresh balance
      let freshQ = User.findById(userId).select('loyalty');
      if (session) freshQ = freshQ.session(session);
      const freshUser = await freshQ.lean();
      const freshBal = Math.max(0, Math.floor(Number(freshUser?.loyalty?.pointsBalance || 0)));
      const clamped = Math.min(Math.abs(effectiveDelta), freshBal);
      if (clamped <= 0) {
        return {
          skipped: true,
          reason: 'zero_balance_to_clawback',
          ledger: null,
          balanceAfter: freshBal
        };
      }
      return applyLedgerDelta({
        userId,
        storefront: sf,
        type,
        points: -clamped,
        orderId,
        orderMongoId,
        idempotencyKey: key,
        rupeeValue,
        expiresAt,
        meta,
        createdBy,
        note,
        session,
        clampNegative: true
      });
    }
    throw createServiceError(
      409,
      'INSUFFICIENT_LOYALTY_POINTS',
      'Loyalty points balance changed concurrently. Please retry.'
    );
  }

  const balanceAfter = Math.max(0, Math.floor(Number(updatedUser.loyalty?.pointsBalance || 0)));

  try {
    const created = await LoyaltyPointLedger.create(
      [
        {
          userId,
          storefront: sf,
          type,
          points: effectiveDelta,
          balanceAfter,
          orderId: orderId ? String(orderId) : null,
          orderMongoId: orderMongoId || null,
          idempotencyKey: key,
          rupeeValue: round2(Number(rupeeValue) || 0),
          expiresAt: expiresAt || null,
          meta: meta && typeof meta === 'object' ? meta : {},
          createdBy: createdBy || null,
          note: String(note || '').slice(0, 500)
        }
      ],
      session ? { session } : undefined
    );

    return {
      skipped: false,
      duplicate: false,
      ledger: created[0].toObject(),
      balanceAfter
    };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      // Compensate User.$inc when running outside a multi-doc transaction
      if (!session) {
        const revertInc = {};
        for (const [k, v] of Object.entries(incPatch)) {
          revertInc[k] = -v;
        }
        await User.updateOne({ _id: userId }, { $inc: revertInc }).catch((revErr) => {
          logger.error('[loyalty] Failed to revert User balance after duplicate ledger race', {
            userId: String(userId),
            idempotencyKey: key,
            message: revErr?.message
          });
        });
      }
      let raceQ = LoyaltyPointLedger.findOne({ userId, idempotencyKey: key });
      if (session) raceQ = raceQ.session(session);
      const raceExisting = await raceQ.lean();
      return {
        skipped: true,
        duplicate: true,
        ledger: raceExisting || null,
        balanceAfter: raceExisting?.balanceAfter ?? currentBalance
      };
    }
    throw err;
  }
}

/**
 * Recomputes a user's cached loyalty balance & lifetime stats from the append-only ledger.
 */
async function repairUserPointsBalanceFromLedger(userId, { session = null, force = false } = {}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    throw createServiceError(400, 'INVALID_USER_ID', 'Valid userId is required');
  }
  const oid = new mongoose.Types.ObjectId(String(userId));

  const agg = LoyaltyPointLedger.aggregate([
    { $match: { userId: oid } },
    {
      $group: {
        _id: '$userId',
        netPoints: { $sum: '$points' },
        earnedPoints: {
          $sum: {
            $cond: [{ $in: ['$type', ['earn', 'referral_reward']] }, '$points', 0]
          }
        },
        redeemedRaw: {
          $sum: {
            $cond: [{ $eq: ['$type', 'redeem'] }, { $abs: '$points' }, 0]
          }
        },
        restoredRaw: {
          $sum: {
            $cond: [{ $eq: ['$type', 'redeem_restore'] }, '$points', 0]
          }
        },
        ledgerCount: { $sum: 1 }
      }
    }
  ]);
  if (session) agg.session(session);
  const rows = await agg;
  const row = rows[0] || {
    netPoints: 0,
    earnedPoints: 0,
    redeemedRaw: 0,
    restoredRaw: 0,
    ledgerCount: 0
  };

  const computedBalance = Math.max(0, Math.floor(Number(row.netPoints || 0)));
  const computedEarned = Math.max(0, Math.floor(Number(row.earnedPoints || 0)));
  const computedRedeemed = Math.max(
    0,
    Math.floor(Number(row.redeemedRaw || 0) - Number(row.restoredRaw || 0))
  );

  let userQ = User.findById(oid).select('loyalty');
  if (session) userQ = userQ.session(session);
  const userDoc = await userQ.lean();
  if (!userDoc) {
    throw createServiceError(404, 'USER_NOT_FOUND', 'User not found');
  }

  const prevBalance = Math.max(0, Math.floor(Number(userDoc.loyalty?.pointsBalance || 0)));
  const prevEarned = Math.max(0, Math.floor(Number(userDoc.loyalty?.pointsLifetimeEarned || 0)));
  const prevRedeemed = Math.max(0, Math.floor(Number(userDoc.loyalty?.pointsLifetimeRedeemed || 0)));

  const drifted =
    prevBalance !== computedBalance ||
    prevEarned !== computedEarned ||
    prevRedeemed !== computedRedeemed;

  if (drifted || force) {
    await User.updateOne(
      { _id: oid },
      {
        $set: {
          'loyalty.pointsBalance': computedBalance,
          'loyalty.pointsLifetimeEarned': computedEarned,
          'loyalty.pointsLifetimeRedeemed': computedRedeemed
        }
      },
      session ? { session } : undefined
    );
  }

  return {
    userId: String(oid),
    drifted,
    repaired: drifted || force,
    ledgerCount: row.ledgerCount,
    previous: {
      pointsBalance: prevBalance,
      pointsLifetimeEarned: prevEarned,
      pointsLifetimeRedeemed: prevRedeemed
    },
    current: {
      pointsBalance: computedBalance,
      pointsLifetimeEarned: computedEarned,
      pointsLifetimeRedeemed: computedRedeemed
    }
  };
}

async function ensureUserPointsBalanceSynced(userId) {
  return repairUserPointsBalanceFromLedger(userId, { force: false });
}

/**
 * Batch repair for admin endpoint POST /api/admin/loyalty-points/repair-balances.
 */
async function repairBalancesBatch({ userId = null, force = false, limit = 200 } = {}) {
  if (userId) {
    const single = await repairUserPointsBalanceFromLedger(userId, { force: Boolean(force) });
    return {
      scanned: 1,
      repaired: single.repaired ? 1 : 0,
      results: [single]
    };
  }

  const safeLimit = Math.min(1000, Math.max(1, Math.floor(Number(limit) || 200)));
  const distinctUserIds = await LoyaltyPointLedger.distinct('userId');
  const targets = distinctUserIds.slice(0, safeLimit);

  let repaired = 0;
  const results = [];
  for (const uid of targets) {
    try {
      const r = await repairUserPointsBalanceFromLedger(uid, { force: Boolean(force) });
      if (r.repaired) repaired += 1;
      if (r.drifted || force) results.push(r);
    } catch (err) {
      logger.warn('[loyalty] repairBalancesBatch skipped user', {
        userId: String(uid),
        message: err?.message
      });
    }
  }

  return {
    scanned: targets.length,
    totalDistinctUsers: distinctUserIds.length,
    repaired,
    results
  };
}

// ==================== ORDER LIFECYCLE OPERATIONS ====================

async function debitRedeemForOrder(order, { session = null } = {}) {
  const redeemed = Math.max(0, Math.floor(Number(order?.loyaltyPoints?.redeemed || 0)));
  if (!order || redeemed <= 0) {
    return { skipped: true, reason: 'no_points_redeemed' };
  }

  const res = await applyLedgerDelta({
    userId: order.userId,
    storefront: order.storefront || 'ecomm',
    type: 'redeem',
    points: -redeemed,
    orderId: order.orderId,
    orderMongoId: order._id,
    idempotencyKey: `redeem:${order.orderId}`,
    rupeeValue: round2(Number(order.loyaltyPoints?.discountInr || 0)),
    note: `Redeemed ${redeemed} pts on order ${order.orderId}`,
    session,
    clampNegative: false
  });

  order.loyaltyPoints = {
    ...(order.loyaltyPoints?.toObject ? order.loyaltyPoints.toObject() : order.loyaltyPoints || {}),
    redeemStatus: 'debited',
    redeemLedgerId: res.ledger?._id || order.loyaltyPoints?.redeemLedgerId || null
  };
  if (typeof order.markModified === 'function') {
    order.markModified('loyaltyPoints');
  }
  return res;
}

async function restoreRedeemForOrder(order, { session = null, reason = 'order_cancelled' } = {}) {
  const redeemed = Math.max(0, Math.floor(Number(order?.loyaltyPoints?.redeemed || 0)));
  const status = String(order?.loyaltyPoints?.redeemStatus || 'none');
  if (!order || redeemed <= 0 || status === 'none' || status === 'restored') {
    return { skipped: true, reason: 'nothing_to_restore' };
  }

  const res = await applyLedgerDelta({
    userId: order.userId,
    storefront: order.storefront || 'ecomm',
    type: 'redeem_restore',
    points: redeemed,
    orderId: order.orderId,
    orderMongoId: order._id,
    idempotencyKey: `redeem_restore:${order.orderId}`,
    rupeeValue: round2(Number(order.loyaltyPoints?.discountInr || 0)),
    meta: { reason },
    note: `Restored ${redeemed} pts from cancelled/failed order ${order.orderId}`,
    session
  });

  order.loyaltyPoints = {
    ...(order.loyaltyPoints?.toObject ? order.loyaltyPoints.toObject() : order.loyaltyPoints || {}),
    redeemStatus: 'restored'
  };
  if (typeof order.markModified === 'function') {
    order.markModified('loyaltyPoints');
  }
  return res;
}

async function creditEarnForOrder(order, { session = null, trigger = 'order_paid' } = {}) {
  if (!order || !order.userId || !order.orderId) {
    return { skipped: true, reason: 'invalid_order' };
  }
  if (String(order.storefront || 'ecomm') === 'dropship') {
    return { skipped: true, reason: 'dropship_excluded' };
  }
  const earnStatus = String(order.loyaltyPoints?.earnStatus || 'none');
  if (earnStatus === 'credited' || earnStatus === 'clawed_back') {
    return { skipped: true, reason: `already_${earnStatus}` };
  }

  const sf = normalizeStorefront(order.storefront || 'ecomm');
  const settings = await getSettings(sf, { session });
  const calc = computeEarnPointsForOrder(order, settings);

  if (calc.points <= 0) {
    order.loyaltyPoints = {
      ...(order.loyaltyPoints?.toObject ? order.loyaltyPoints.toObject() : order.loyaltyPoints || {}),
      earned: 0,
      earnStatus: 'skipped'
    };
    if (typeof order.markModified === 'function') {
      order.markModified('loyaltyPoints');
    }
    return { skipped: true, reason: calc.reason || 'zero_points' };
  }

  const res = await applyLedgerDelta({
    userId: order.userId,
    storefront: sf,
    type: 'earn',
    points: calc.points,
    orderId: order.orderId,
    orderMongoId: order._id,
    idempotencyKey: `earn:${order.orderId}`,
    rupeeValue: round2(calc.points * Number(settings.redeemRupeePerPoint || 0)),
    expiresAt: calc.expiresAt,
    meta: { trigger, earnBaseInr: calc.base },
    note: `Earned ${calc.points} pts on order ${order.orderId}`,
    session
  });

  order.loyaltyPoints = {
    ...(order.loyaltyPoints?.toObject ? order.loyaltyPoints.toObject() : order.loyaltyPoints || {}),
    earned: calc.points,
    earnStatus: 'credited',
    earnLedgerId: res.ledger?._id || order.loyaltyPoints?.earnLedgerId || null,
    earnCreditedAt: order.loyaltyPoints?.earnCreditedAt || new Date()
  };
  if (typeof order.markModified === 'function') {
    order.markModified('loyaltyPoints');
  }
  return res;
}

async function clawbackEarnForOrder(order, { session = null, trigger = 'rto_or_refund' } = {}) {
  if (!order || !order.userId || !order.orderId) {
    return { skipped: true, reason: 'invalid_order' };
  }
  const earned = Math.max(0, Math.floor(Number(order.loyaltyPoints?.earned || 0)));
  const earnStatus = String(order.loyaltyPoints?.earnStatus || 'none');
  if (earned <= 0 || earnStatus !== 'credited') {
    return { skipped: true, reason: 'no_credited_earn_to_clawback' };
  }

  const sf = normalizeStorefront(order.storefront || 'ecomm');
  const res = await applyLedgerDelta({
    userId: order.userId,
    storefront: sf,
    type: 'earn_clawback',
    points: -earned,
    orderId: order.orderId,
    orderMongoId: order._id,
    idempotencyKey: `earn_clawback:${order.orderId}`,
    meta: { trigger },
    note: `Clawed back ${earned} pts for order ${order.orderId} (${trigger})`,
    session,
    clampNegative: true
  });

  order.loyaltyPoints = {
    ...(order.loyaltyPoints?.toObject ? order.loyaltyPoints.toObject() : order.loyaltyPoints || {}),
    earnStatus: 'clawed_back',
    clawbackLedgerId: res.ledger?._id || order.loyaltyPoints?.clawbackLedgerId || null,
    clawedBackAt: new Date()
  };
  if (typeof order.markModified === 'function') {
    order.markModified('loyaltyPoints');
  }
  return res;
}

async function manualAdjustPoints({
  userId,
  points,
  note = '',
  storefront = 'ecomm',
  adminUserId = null
}) {
  const pts = Math.trunc(Number(points));
  if (!Number.isFinite(pts) || pts === 0) {
    throw createServiceError(400, 'INVALID_POINTS', 'points must be a non-zero integer');
  }
  const sf = normalizeStorefront(storefront);
  const settings = await getSettings(sf);
  const adjustUuid = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;

  return applyLedgerDelta({
    userId,
    storefront: sf,
    type: 'adjust',
    points: pts,
    idempotencyKey: `adjust:${adjustUuid}`,
    rupeeValue: round2(Math.abs(pts) * Number(settings.redeemRupeePerPoint || 0)),
    createdBy: adminUserId || null,
    note: String(note || 'Admin manual adjustment').trim().slice(0, 500),
    clampNegative: false
  });
}

// ==================== EARN RULES CRUD ====================

async function listEarnRules(storefront = 'ecomm') {
  const sf = normalizeStorefront(storefront);
  return LoyaltyEarnRule.find({ storefront: sf })
    .sort({ priority: -1, createdAt: -1 })
    .lean();
}

async function createEarnRule(payload = {}, adminUserId = null) {
  const sf = normalizeStorefront(payload.storefront || 'ecomm');
  const name = String(payload.name || '').trim();
  if (!name) {
    throw createServiceError(400, 'RULE_NAME_REQUIRED', 'Rule name is required');
  }
  const scope = ['global', 'category', 'product'].includes(payload.scope) ? payload.scope : 'global';
  if (scope === 'category' && !String(payload.categorySlug || '').trim()) {
    throw createServiceError(400, 'CATEGORY_SLUG_REQUIRED', 'categorySlug is required for category scope');
  }
  if (scope === 'product' && (!payload.productId || !mongoose.Types.ObjectId.isValid(String(payload.productId)))) {
    throw createServiceError(400, 'PRODUCT_ID_REQUIRED', 'Valid productId is required for product scope');
  }

  const rule = await LoyaltyEarnRule.create({
    storefront: sf,
    name,
    scope,
    categorySlug: scope === 'category' ? String(payload.categorySlug).trim().toLowerCase() : null,
    productId: scope === 'product' ? payload.productId : null,
    earnMultiplier: payload.earnMultiplier != null ? Math.max(0, Number(payload.earnMultiplier)) : 1,
    earnPointsPerRupeeOverride:
      payload.earnPointsPerRupeeOverride != null && payload.earnPointsPerRupeeOverride !== ''
        ? Math.max(0, Number(payload.earnPointsPerRupeeOverride))
        : null,
    priority: Number.isFinite(Number(payload.priority)) ? Number(payload.priority) : 0,
    isActive: payload.isActive !== undefined ? Boolean(payload.isActive) : true,
    startsAt: payload.startsAt ? new Date(payload.startsAt) : null,
    endsAt: payload.endsAt ? new Date(payload.endsAt) : null,
    createdBy: adminUserId || null,
    updatedBy: adminUserId || null
  });
  return rule.toObject();
}

async function updateEarnRule(id, payload = {}, adminUserId = null) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) {
    throw createServiceError(400, 'INVALID_RULE_ID', 'Invalid rule id');
  }
  const $set = {};
  if (payload.name !== undefined) {
    const n = String(payload.name || '').trim();
    if (!n) throw createServiceError(400, 'RULE_NAME_REQUIRED', 'Rule name cannot be empty');
    $set.name = n;
  }
  if (payload.scope !== undefined) {
    if (!['global', 'category', 'product'].includes(payload.scope)) {
      throw createServiceError(400, 'INVALID_SCOPE', 'scope must be global, category, or product');
    }
    $set.scope = payload.scope;
  }
  if (payload.categorySlug !== undefined) {
    $set.categorySlug = payload.categorySlug ? String(payload.categorySlug).trim().toLowerCase() : null;
  }
  if (payload.productId !== undefined) {
    if (payload.productId && !mongoose.Types.ObjectId.isValid(String(payload.productId))) {
      throw createServiceError(400, 'INVALID_PRODUCT_ID', 'Invalid productId');
    }
    $set.productId = payload.productId || null;
  }
  if (payload.earnMultiplier !== undefined) {
    const v = Number(payload.earnMultiplier);
    if (!Number.isFinite(v) || v < 0) throw createServiceError(400, 'INVALID_MULTIPLIER', 'earnMultiplier must be >= 0');
    $set.earnMultiplier = v;
  }
  if (payload.earnPointsPerRupeeOverride !== undefined) {
    $set.earnPointsPerRupeeOverride =
      payload.earnPointsPerRupeeOverride === null || payload.earnPointsPerRupeeOverride === ''
        ? null
        : Math.max(0, Number(payload.earnPointsPerRupeeOverride));
  }
  if (payload.priority !== undefined) $set.priority = Number(payload.priority) || 0;
  if (payload.isActive !== undefined) $set.isActive = Boolean(payload.isActive);
  if (payload.startsAt !== undefined) $set.startsAt = payload.startsAt ? new Date(payload.startsAt) : null;
  if (payload.endsAt !== undefined) $set.endsAt = payload.endsAt ? new Date(payload.endsAt) : null;
  if (adminUserId) $set.updatedBy = adminUserId;

  const updated = await LoyaltyEarnRule.findByIdAndUpdate(
    id,
    { $set },
    { new: true, runValidators: true }
  ).lean();

  if (!updated) {
    throw createServiceError(404, 'RULE_NOT_FOUND', 'Loyalty earn rule not found');
  }
  return updated;
}

async function deleteEarnRule(id) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) {
    throw createServiceError(400, 'INVALID_RULE_ID', 'Invalid rule id');
  }
  const deleted = await LoyaltyEarnRule.findByIdAndDelete(id).lean();
  if (!deleted) {
    throw createServiceError(404, 'RULE_NOT_FOUND', 'Loyalty earn rule not found');
  }
  return deleted;
}

module.exports = {
  normalizeStorefront,
  round2,
  getSettings,
  getPublicSettings,
  formatPublicSettings,
  updateSettings,
  computeRedeemQuote,
  computeEarnPointsForOrder,
  applyLedgerDelta,
  repairUserPointsBalanceFromLedger,
  ensureUserPointsBalanceSynced,
  repairBalancesBatch,
  debitRedeemForOrder,
  restoreRedeemForOrder,
  creditEarnForOrder,
  clawbackEarnForOrder,
  manualAdjustPoints,
  listEarnRules,
  createEarnRule,
  updateEarnRule,
  deleteEarnRule
};
